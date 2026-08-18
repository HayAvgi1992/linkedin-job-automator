/**
 * Background Service Worker
 * Manages ALL apply orchestration (single + bulk) — survives popup closure.
 * Syncs state to chrome.storage so popup can read progress on (re)open.
 */

import type { BulkApplySettings, JobStatus } from '../types';
import { APPLY_OUTCOME, APPLY_REASON, PAGE_STATE, isInternalApplySignal, type PageState } from '../constants/apply';
import { BULK_APPLY_SETTINGS_KEY, DEFAULT_BULK_APPLY_SETTINGS } from '../constants/bulkApply';
import { JOB_STATUS, isSearchExcluded } from '../constants/jobStatus';

console.log('Job Search Extension - Background Service Worker Started');

const API_BASE = 'http://localhost:3001';

/** Append a timestamped event to bulkApplyTrace in chrome.storage for debugging. */
async function traceBulkApply(event: string, detail: Record<string, unknown> = {}): Promise<void> {
  const entry = { ts: Date.now(), event, ...detail };
  console.log(`[bulk-trace] ${event}`, detail);
  try {
    const { bulkApplyTrace = [] } = await chrome.storage.local.get('bulkApplyTrace');
    const trace = [...(bulkApplyTrace as typeof entry[]), entry].slice(-100);
    await chrome.storage.local.set({ bulkApplyTrace: trace });
  } catch {}
}

// Delay between bulk apply jobs — avoids LinkedIn "applying too fast"
// rate-limiting. The range is user-configurable from the popup (stored in
// chrome.storage); read fresh before each wait so tuning applies mid-run.
// Randomized within the range so the cadence looks human, not robotic.
async function getBulkApplyDelayMs(): Promise<number> {
  const stored = await chrome.storage.local.get(BULK_APPLY_SETTINGS_KEY);
  const { delayMinSec, delayMaxSec } = {
    ...DEFAULT_BULK_APPLY_SETTINGS,
    ...((stored[BULK_APPLY_SETTINGS_KEY] as Partial<BulkApplySettings>) || {}),
  };
  const minMs = Math.max(0, delayMinSec * 1000);
  const maxMs = Math.max(minMs, delayMaxSec * 1000);
  return minMs + Math.floor(Math.random() * (maxMs - minMs));
}

// MV3 service workers can be killed after ~30s idle. A single long setTimeout
// would let the worker die mid-delay and silently stop the bulk run. Sleep in
// sub-30s chunks, touching chrome.storage each chunk to reset the idle timer,
// and re-check the stop flag so a long delay stays interruptible.
const SW_KEEPALIVE_CHUNK = 20000; // 20s
async function interruptibleDelay(totalMs: number): Promise<void> {
  let remaining = totalMs;
  while (remaining > 0) {
    if (shouldStopRequested) return;
    const chunk = Math.min(SW_KEEPALIVE_CHUNK, remaining);
    await new Promise(r => setTimeout(r, chunk));
    await chrome.storage.local.get('bulkApplyState');
    remaining -= chunk;
  }
}

// ============================================
// SEND MESSAGE WITH ERROR HANDLING
// ============================================

function sendTabMessage(tabId: number, message: any): Promise<any> {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ success: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(response);
      }
    });
  });
}

/**
 * Send easyApply_start to a tab and wait for the content script to send
 * back an easyApply_complete message. This avoids the MV3 message channel
 * timeout that kills long-running sendResponse callbacks.
 */
function sendApplyAndWaitForComplete(
  tabId: number,
  visitorId: string,
  maxWait = 120000,
  answerOverride?: { field: string; value: string },
): Promise<any> {
  return new Promise((resolve) => {
    let resolved = false;

    const cleanup = () => {
      clearTimeout(timeout);
      chrome.runtime.onMessage.removeListener(listener);
      chrome.tabs.onUpdated.removeListener(tabListener);
    };

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        cleanup();
        resolve({ success: false, error: 'Apply timed out waiting for content script response' });
      }
    }, maxWait);

    // Listen for the completion message from the content script
    function listener(request: any, sender: chrome.runtime.MessageSender) {
      if (request.action === 'easyApply_complete' && sender.tab?.id === tabId) {
        if (!resolved) {
          resolved = true;
          cleanup();
          traceBulkApply('easyApply_complete', { tabId, result: request.result });
          resolve(request.result || { success: false, error: 'No result from content script' });
        }
      }
    }
    chrome.runtime.onMessage.addListener(listener);

    // Watch for tab navigating AWAY from /apply/ — means LinkedIn accepted
    // the submission and redirected. The content script is destroyed so it
    // can't send easyApply_complete, but the navigation IS the success signal.
    let wasOnApplyPage = false;
    function tabListener(updatedId: number, info: { url?: string; status?: string }) {
      if (updatedId !== tabId || resolved) return;
      if (info.url?.includes('/apply')) {
        wasOnApplyPage = true;
      } else if (wasOnApplyPage && info.url && !info.url.includes('/apply')) {
        console.log(`✅ Background: Tab ${tabId} navigated away from /apply/ → ${info.url} (treating as successful submit)`);
        traceBulkApply('apply_navigated_away_success', { tabId, url: info.url });
        if (!resolved) {
          resolved = true;
          cleanup();
          resolve({ success: true, questionsAnswered: 0, navigatedAway: true });
        }
      }
    }
    chrome.tabs.onUpdated.addListener(tabListener);

    // Also check current URL to set wasOnApplyPage
    chrome.tabs.get(tabId, (tab) => {
      if (tab?.url?.includes('/apply')) wasOnApplyPage = true;
    });

    // Fire easyApply_start — content script will acknowledge immediately
    // and send easyApply_complete when done
    sendTabMessage(tabId, { action: 'easyApply_start', visitorId, answerOverride });
  });
}

// ============================================
// CONTENT SCRIPT RE-INJECTION (Bug 8)
// ============================================

function isLinkedInUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const { hostname, protocol } = new URL(url);
    if (protocol !== 'https:' && protocol !== 'http:') return false;
    return hostname === 'linkedin.com' || hostname.endsWith('.linkedin.com');
  } catch {
    return false;
  }
}

async function pingContentScript(tabId: number, attempts = 8): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    const pong = await sendTabMessage(tabId, { action: 'ping' });
    if (pong?.pong) return true;
    await new Promise(r => setTimeout(r, 200));
  }
  return false;
}

function waitForTabComplete(tabId: number, timeoutMs = 15000): Promise<void> {
  return new Promise((resolve) => {
    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === 'complete') {
        resolve();
        return;
      }
      const timeout = setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }, timeoutMs);
      function listener(id: number, info: { status?: string }) {
        if (id === tabId && info.status === 'complete') {
          clearTimeout(timeout);
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      }
      chrome.tabs.onUpdated.addListener(listener);
    }).catch(() => resolve());
  });
}

/**
 * After an extension reload the old content-script world is dead until the
 * LinkedIn tab is refreshed. Re-inject the declared content_scripts files
 * (CRXJS loader IIFE). Never use executeScript({ func: () => import(url) }) —
 * Chrome reports that as a missing host permission.
 */
async function ensureContentScript(
  tabId: number,
  options: { allowReload?: boolean } = {},
): Promise<boolean> {
  if (await pingContentScript(tabId, 1)) return true;

  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return false;
  }

  if (!isLinkedInUrl(tab.url)) {
    console.error('❌ Background: Refusing inject into non-LinkedIn tab:', tab.url);
    return false;
  }

  const manifestScripts = chrome.runtime.getManifest().content_scripts?.[0]?.js;
  const scriptFiles = manifestScripts?.length ? manifestScripts : ['src/content/index.ts'];

  console.log(`🔧 Background: Re-injecting content script into tab ${tabId}`, tab.url);
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files: scriptFiles,
    });
    // Loader IIFE import()s the real module asynchronously.
    if (await pingContentScript(tabId, 15)) return true;
  } catch (err) {
    console.warn('⚠️ Background: files inject failed:', err, 'tab url:', tab.url);
  }

  if (!options.allowReload) return false;

  try {
    console.log(`🔄 Background: Reloading LinkedIn tab ${tabId} so declared content scripts inject`);
    await chrome.tabs.reload(tabId);
    await waitForTabComplete(tabId);
    return pingContentScript(tabId, 20);
  } catch (err) {
    console.error('❌ Background: Tab reload failed:', err);
    return false;
  }
}

async function getLinkedInTabId(preferred?: number): Promise<number | undefined> {
  if (preferred) {
    try {
      const tab = await chrome.tabs.get(preferred);
      if (tab.id && isLinkedInUrl(tab.url)) return tab.id;
    } catch {}
  }

  const queries: chrome.tabs.QueryInfo[] = [
    { active: true, url: '*://www.linkedin.com/*' },
    { active: true, url: '*://*.linkedin.com/*' },
    { active: true, url: '*://linkedin.com/*' },
    { url: '*://www.linkedin.com/*' },
    { url: '*://*.linkedin.com/*' },
  ];
  for (const query of queries) {
    const [tab] = await chrome.tabs.query(query);
    if (tab?.id && isLinkedInUrl(tab.url)) return tab.id;
  }
  return undefined;
}

async function sendToLinkedInTab(
  message: unknown,
  preferredTabId?: number,
  options: { allowReload?: boolean } = {},
): Promise<any> {
  const tabId = await getLinkedInTabId(preferredTabId);
  if (!tabId) return { success: false, error: 'Please open a LinkedIn page first' };
  if (!(await ensureContentScript(tabId, options))) {
    return { success: false, error: 'Could not connect to LinkedIn. Refresh the LinkedIn tab and try again.' };
  }
  return sendTabMessage(tabId, message);
}

function linkedInTabIdFromSender(
  sender: chrome.runtime.MessageSender,
  requestTabId?: number,
): number | undefined {
  if (sender.tab?.id && isLinkedInUrl(sender.tab.url)) return sender.tab.id;
  return requestTabId;
}

// ============================================
// WAIT FOR TAB READY + JOB PAGE RENDERED (Bug 4/5)
// ============================================

interface TabReadyResult {
  ready: boolean;
  pageState: PageState;
}

interface TerminalSkip {
  status: JobStatus;
  reason: string;
}

function terminalFromPageState(pageState: PageState): TerminalSkip | null {
  switch (pageState) {
    case PAGE_STATE.alreadyApplied:
      return { status: JOB_STATUS.applied, reason: APPLY_REASON.alreadyApplied };
    case PAGE_STATE.noLongerAccepting:
      return { status: JOB_STATUS.closed, reason: APPLY_REASON.noLongerAccepting };
    case PAGE_STATE.externalApply:
      return { status: JOB_STATUS.skipped, reason: APPLY_REASON.notEasyApply };
    default:
      return null;
  }
}

function terminalFromApplyError(error?: string): TerminalSkip | null {
  if (!error) return null;
  if (error === APPLY_OUTCOME.alreadyApplied || error === APPLY_REASON.alreadyApplied) {
    return { status: JOB_STATUS.applied, reason: APPLY_REASON.alreadyApplied };
  }
  if (error === APPLY_OUTCOME.noLongerAccepting || error === APPLY_REASON.noLongerAccepting) {
    return { status: JOB_STATUS.closed, reason: APPLY_REASON.noLongerAccepting };
  }
  if (error === APPLY_OUTCOME.notEasyApply || error === APPLY_REASON.notEasyApply) {
    return { status: JOB_STATUS.skipped, reason: APPLY_REASON.notEasyApply };
  }
  return null;
}

function publicApplyError(error?: string): string {
  if (!error || isInternalApplySignal(error)) return 'Apply page did not load';
  return error;
}

async function persistJobStatus(jobId: string, status: JobStatus): Promise<void> {
  const result = await chrome.storage.local.get(['jobStatuses', 'jobs']);
  const jobStatuses = { ...((result.jobStatuses as Record<string, JobStatus>) || {}) };
  jobStatuses[jobId] = status;
  const payload: Record<string, unknown> = { jobStatuses };
  if (isSearchExcluded(status)) {
    payload.jobs = ((result.jobs as Array<{ linkedinJobId: string }>) || [])
      .filter(j => j.linkedinJobId !== jobId);
  }
  await chrome.storage.local.set(payload);
}

async function recordBulkSkip(
  state: BulkApplyStorageState,
  index: number,
  jobId: string,
  skip: TerminalSkip,
  duration: number,
  tabId?: number,
): Promise<void> {
  await persistJobStatus(jobId, skip.status);
  state.results[index] = { ...state.results[index], status: 'skipped', error: skip.reason, duration };
  await chrome.storage.local.set({ bulkApplyState: state });
  if (tabId) {
    await traceBulkApply('tab_close', { reason: skip.status, error: skip.reason, jobId, tabId });
    try { await chrome.tabs.remove(tabId); } catch {}
  }
}

/** Wait for tab to load AND job page to fully render (not just status=complete) */
function waitForJobPageReady(tabId: number, maxWait = 30000): Promise<TabReadyResult> {
  return new Promise((resolve) => {
    let resolved = false;
    const startTime = Date.now();

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        console.log(`⏰ Background: Tab ${tabId} page ready timeout after ${maxWait}ms`);
        resolve({ ready: false, pageState: PAGE_STATE.loading });
      }
    }, maxWait);

    const checkPage = async () => {
      if (resolved) return;
      if (Date.now() - startTime > maxWait) return;

      // First ensure content script is available
      const hasContentScript = await ensureContentScript(tabId);
      if (!hasContentScript) {
        if (!resolved) setTimeout(checkPage, 1000);
        return;
      }

      // Now ask content script what's on the page
      const result = await sendTabMessage(tabId, { action: 'easyApply_checkPage' });

      if (result?.ready && !resolved) {
        resolved = true;
        clearTimeout(timeout);
        console.log(`✅ Background: Tab ${tabId} page ready, state: ${result.pageState} (${Date.now() - startTime}ms)`);
        resolve({ ready: true, pageState: result.pageState });
        return;
      }

      // Not ready yet — retry
      if (!resolved) {
        setTimeout(checkPage, 500);
      }
    };

    // Wait for tab status=complete, then start checking page content
    chrome.tabs.onUpdated.addListener(function listener(updatedId, info) {
      if (updatedId === tabId && info.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(listener);
        // Give SPA a moment to start rendering
        setTimeout(checkPage, 1000);
      }
    });

    // Also check immediately in case tab is already loaded
    chrome.tabs.get(tabId, (tab) => {
      if (tab?.status === 'complete') {
        setTimeout(checkPage, 500);
      }
    });
  });
}

async function followSduiNavigation(
  tabId: number,
  visitorId: string,
  applyUrl: string,
): Promise<{ response?: any; skip?: TerminalSkip; error?: string }> {
  await chrome.tabs.update(tabId, { url: applyUrl });
  const applyReady = await waitForJobPageReady(tabId, 25000);
  const skip = terminalFromPageState(applyReady.pageState);
  if (skip) return { skip };
  if (!applyReady.ready || applyReady.pageState !== PAGE_STATE.easyApply) {
    const recheck = await waitForJobPageReady(tabId, 8000);
    const retrySkip = terminalFromPageState(recheck.pageState);
    if (retrySkip) return { skip: retrySkip };
    return { error: 'Apply page did not load' };
  }
  return { response: await sendApplyAndWaitForComplete(tabId, visitorId) };
}

async function resolveApplyAttempt(
  tabId: number,
  visitorId: string,
  response: any,
): Promise<{ response?: any; skip?: TerminalSkip; error?: string }> {
  const fromError = terminalFromApplyError(response?.error);
  if (fromError) return { skip: fromError };

  if (isInternalApplySignal(response?.error) && response?.navigatingTo) {
    const followed = await followSduiNavigation(tabId, visitorId, response.navigatingTo);
    if (followed.skip) return followed;
    const after = terminalFromApplyError(followed.response?.error);
    if (after) return { skip: after };
    if (followed.error || isInternalApplySignal(followed.response?.error)) {
      const recheck = await waitForJobPageReady(tabId, 8000);
      const retrySkip = terminalFromPageState(recheck.pageState);
      if (retrySkip) return { skip: retrySkip };
      return { error: publicApplyError(followed.error || followed.response?.error) };
    }
    return { response: followed.response };
  }

  if (isInternalApplySignal(response?.error)) {
    return { error: publicApplyError(response.error) };
  }

  return { response };
}

// ============================================
// EXTRACT JOB ID FROM URL
// ============================================

function extractJobIdFromUrl(url: string): string | null {
  const match = url.match(/\/jobs\/view\/(\d+)/);
  return match ? match[1] : null;
}

// ============================================
// SINGLE JOB APPLY (opens tab, applies, closes tab)
// ============================================

async function handleApplyToJob(
  jobId: string,
  visitorId: string,
): Promise<{ success: boolean; error?: string; questionsAnswered?: number; needsInput?: any; tabId?: number; skipped?: boolean; skipReason?: string }> {
  let tabId: number | undefined;
  let originalTabId: number | undefined;
  try {
    // Record the original active tab so we can focus back to it after apply
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    originalTabId = activeTab?.id;

    const tab = await chrome.tabs.create({
      url: `https://www.linkedin.com/jobs/view/${jobId}`,
      active: true,
    });
    tabId = tab.id;
    if (!tabId) return { success: false, error: 'Failed to open tab' };

    console.log(`🚀 Background: Apply to job ${jobId}, tab ${tabId}`);

    // Bug 4 fix: Wait for FULL page render, not just content script ping
    const pageReady = await waitForJobPageReady(tabId, 30000);

    if (!pageReady.ready) {
      return { success: false, error: 'Page took too long to load' };
    }

    const pageSkip = terminalFromPageState(pageReady.pageState);
    if (pageSkip) {
      await persistJobStatus(jobId, pageSkip.status);
      return { success: false, skipped: true, skipReason: pageSkip.reason };
    }

    let response = await sendApplyAndWaitForComplete(tabId, visitorId);
    console.log(`🔍 Background: [${jobId}] Initial easyApply_start response:`, JSON.stringify(response));

    const resolved = await resolveApplyAttempt(tabId, visitorId, response);
    if (resolved.skip) {
      await persistJobStatus(jobId, resolved.skip.status);
      return { success: false, skipped: true, skipReason: resolved.skip.reason };
    }
    if (resolved.error) {
      return { success: false, error: resolved.error };
    }
    response = resolved.response;

    // Handle needsInput — keep tab open (for single-job flow, modal shows on page via Bug 3)
    if (response?.needsInput) {
      console.log(`🔍 Background: [${jobId}] Needs input: ${response.needsInput.field}`);
      const keepTabId = tabId;
      tabId = undefined; // Don't close tab in finally
      return { ...response, tabId: keepTabId };
    }

    if (response?.success) {
      await persistJobStatus(jobId, JOB_STATUS.applied);
      console.log(`✅ Background: [${jobId}] Marked as applied in storage`);
    } else {
      console.log(`❌ Background: [${jobId}] Apply failed. success=${response?.success}, error=${response?.error}`);
    }

    const finalResult = response || { success: false, error: 'No response from content script' };
    console.log(`🔍 Background: [${jobId}] Final result:`, JSON.stringify(finalResult));
    return finalResult;
  } catch (err: any) {
    console.error('❌ Background: Apply error:', err);
    return { success: false, error: err.message };
  } finally {
    if (tabId) {
      try { await chrome.tabs.remove(tabId); } catch {}
    }
    // Focus back to the tab the user was on before we opened the apply tab
    if (originalTabId) {
      try { await chrome.tabs.update(originalTabId, { active: true }); } catch {}
    }
  }
}

// ============================================
// APPLY ON CURRENT TAB (Bug 2 fix — extracts jobId, persists status)
// ============================================

async function handleApplyOnCurrentTab(
  visitorId: string,
): Promise<any> {
  try {
    const tabs = await chrome.tabs.query({ active: true, url: '*://www.linkedin.com/*' });
    const tab = tabs[0];
    if (!tab?.id) return { success: false, error: 'Please open a LinkedIn job page first' };

    // Extract jobId from the current tab URL
    const jobId = tab.url ? extractJobIdFromUrl(tab.url) : null;

    let response = await sendApplyAndWaitForComplete(tab.id, visitorId);
    const resolved = await resolveApplyAttempt(tab.id, visitorId, response);
    if (resolved.skip) {
      if (jobId) await persistJobStatus(jobId, resolved.skip.status);
      return { success: false, skipped: true, skipReason: resolved.skip.reason, jobId };
    }
    if (resolved.error) {
      return { success: false, error: resolved.error, jobId };
    }
    response = resolved.response;

    if (response?.needsInput) {
      return { ...response, tabId: tab.id, jobId };
    }

    if (response?.success && jobId) {
      await persistJobStatus(jobId, JOB_STATUS.applied);
      console.log(`✅ Background: Current-tab job ${jobId} marked as applied in storage`);
    }

    if (!response) return { success: false, error: 'No response from content script' };
    return { ...response, jobId };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

// ============================================
// BULK APPLY ORCHESTRATION (Bugs 4, 5, 7, 8)
// ============================================

interface BulkJob {
  linkedinJobId: string;
  title: string;
  company: string;
}

interface BulkApplyStorageState {
  isRunning: boolean;
  shouldStop: boolean;
  currentIndex: number;
  total: number;
  currentJobId: string;
  currentJobTitle: string;
  currentJobCompany: string;
  startedAt: number;
  results: Array<{
    jobId: string;
    title: string;
    company: string;
    status: 'pending' | 'applying' | 'applied' | 'failed' | 'skipped' | 'cancelled';
    error?: string;
    duration?: number;
  }>;
}

let bulkApplyRunning = false;
let shouldStopRequested = false;

(async () => {
  try {
    const { bulkApplyState } = await chrome.storage.local.get('bulkApplyState');
    const state = bulkApplyState as BulkApplyStorageState | undefined;
    if (state?.isRunning && !bulkApplyRunning) {
      state.isRunning = false;
      state.shouldStop = false;
      state.currentJobId = '';
      state.currentJobTitle = '';
      state.currentJobCompany = '';
      await chrome.storage.local.set({ bulkApplyState: state });
      console.warn('🧟 Reconciled zombie bulkApplyState on SW startup');
    }
  } catch {}
})();

async function handleBulkApply(jobs: BulkJob[], visitorId: string): Promise<void> {
  if (bulkApplyRunning) {
    console.warn('⚠️ Bulk apply already running, ignoring request');
    return;
  }
  bulkApplyRunning = true;
  shouldStopRequested = false;

  // Record the original active tab to focus back after all jobs are done
  let originalTabId: number | undefined;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    originalTabId = activeTab?.id;
  } catch {}

  const state: BulkApplyStorageState = {
    isRunning: true,
    shouldStop: false,
    currentIndex: 0,
    total: jobs.length,
    currentJobId: '',
    currentJobTitle: '',
    currentJobCompany: '',
    startedAt: Date.now(),
    results: jobs.map(j => ({
      jobId: j.linkedinJobId,
      title: j.title,
      company: j.company,
      status: 'pending' as const,
    })),
  };

  await chrome.storage.local.set({ bulkApplyState: state });
  await chrome.storage.local.set({ bulkApplyTrace: [] });
  console.log(`🚀 Background: Starting bulk apply for ${jobs.length} jobs`);
  await traceBulkApply('bulk_start', { total: jobs.length, visitorId: visitorId ? 'set' : 'MISSING' });

  try {
  for (let i = 0; i < jobs.length; i++) {
    if (shouldStopRequested) {
      console.log('🛑 Background: Stop signal received, cancelling remaining jobs');
      for (let j = i; j < jobs.length; j++) {
        state.results[j].status = 'cancelled';
      }
      break;
    }

    const job = jobs[i];
    const jobStart = Date.now();

    // Update progress
    state.currentIndex = i + 1;
    state.currentJobId = job.linkedinJobId;
    state.currentJobTitle = job.title;
    state.currentJobCompany = job.company;
    state.results[i].status = 'applying';
    await chrome.storage.local.set({ bulkApplyState: state });

    console.log(`📋 Background: [${i + 1}/${jobs.length}] Opening: ${job.title}`);

    let tabId: number | undefined;
    try {
      // Open tab — active so user can see any modals (Bug 3)
      const tab = await chrome.tabs.create({
        url: `https://www.linkedin.com/jobs/view/${job.linkedinJobId}`,
        active: true,
      });
      tabId = tab.id;

      if (!tabId) {
        state.results[i] = { ...state.results[i], status: 'failed', error: 'Failed to open tab', duration: Date.now() - jobStart };
        await chrome.storage.local.set({ bulkApplyState: state });
        continue;
      }

      // Bug 4 fix: Wait for FULL page render with element detection
      console.log(`📋 Background: [${i + 1}/${jobs.length}] Waiting for page to render...`);
      const pageReady = await waitForJobPageReady(tabId, 30000);
      await traceBulkApply('page_ready', { jobId: job.linkedinJobId, title: job.title, tabId, ...pageReady });

      if (!pageReady.ready) {
        state.results[i] = { ...state.results[i], status: 'failed', error: 'Page load timeout', duration: Date.now() - jobStart };
        await chrome.storage.local.set({ bulkApplyState: state });
        await traceBulkApply('tab_close', { reason: 'page_load_timeout', jobId: job.linkedinJobId, tabId });
        try { await chrome.tabs.remove(tabId); } catch {}
        continue;
      }

      const pageSkip = terminalFromPageState(pageReady.pageState);
      if (pageSkip) {
        console.log(`⏭️ Background: Skipping ${job.title} — ${pageSkip.reason}`);
        await recordBulkSkip(state, i, job.linkedinJobId, pageSkip, Date.now() - jobStart, tabId);
        continue;
      }

      // Send apply command
      console.log(`📋 Background: [${i + 1}/${jobs.length}] Applying to ${job.title}...`);
      await traceBulkApply('apply_start', { jobId: job.linkedinJobId, tabId });
      let response = await sendApplyAndWaitForComplete(tabId, visitorId);
      await traceBulkApply('apply_response', { jobId: job.linkedinJobId, response });

      const resolved = await resolveApplyAttempt(tabId, visitorId, response);
      if (resolved.skip) {
        await recordBulkSkip(state, i, job.linkedinJobId, resolved.skip, Date.now() - jobStart, tabId);
        continue;
      }
      if (resolved.error) {
        state.results[i] = { ...state.results[i], status: 'failed', error: publicApplyError(resolved.error), duration: Date.now() - jobStart };
        await chrome.storage.local.set({ bulkApplyState: state });
        try { await chrome.tabs.remove(tabId); } catch {}
        continue;
      }
      response = resolved.response;

      // Handle needs input — skip in bulk mode (stays in queue for a later run)
      if (response?.needsInput) {
        state.results[i] = { ...state.results[i], status: 'skipped', error: `Needs input: ${response.needsInput.field}`, duration: Date.now() - jobStart };
        await chrome.storage.local.set({ bulkApplyState: state });
        try { await chrome.tabs.remove(tabId); } catch {}
        continue;
      }

      if (response?.success) {
        await persistJobStatus(job.linkedinJobId, JOB_STATUS.applied);
        state.results[i] = { ...state.results[i], status: 'applied', duration: Date.now() - jobStart };
        console.log(`✅ Background: [${i + 1}/${jobs.length}] Applied to ${job.title}`);
      } else {
        console.log(`🔄 Background: [${i + 1}/${jobs.length}] Retrying ${job.title}...`);
        await new Promise(r => setTimeout(r, 3000));
        const retryResolved = await resolveApplyAttempt(
          tabId,
          visitorId,
          await sendApplyAndWaitForComplete(tabId, visitorId),
        );

        if (retryResolved.skip) {
          await recordBulkSkip(state, i, job.linkedinJobId, retryResolved.skip, Date.now() - jobStart, tabId);
          continue;
        }

        if (retryResolved.response?.success) {
          await persistJobStatus(job.linkedinJobId, JOB_STATUS.applied);
          state.results[i] = { ...state.results[i], status: 'applied', duration: Date.now() - jobStart };
          console.log(`✅ Background: [${i + 1}/${jobs.length}] Applied to ${job.title} (retry)`);
        } else {
          const errorMsg = publicApplyError(retryResolved.error || retryResolved.response?.error || response?.error);
          state.results[i] = { ...state.results[i], status: 'failed', error: errorMsg, duration: Date.now() - jobStart };
          console.log(`❌ Background: [${i + 1}/${jobs.length}] Failed: ${job.title} — ${errorMsg}`);
        }
      }

      // Close tab
      await traceBulkApply('tab_close', {
        reason: state.results[i].status,
        error: state.results[i].error,
        jobId: job.linkedinJobId,
        tabId,
        durationMs: Date.now() - jobStart,
      });
      try { await chrome.tabs.remove(tabId); } catch {}

      // Persist progress
      await chrome.storage.local.set({ bulkApplyState: state });

      if (i < jobs.length - 1) {
        if (shouldStopRequested) {
          for (let j = i + 1; j < jobs.length; j++) {
            state.results[j].status = 'cancelled';
          }
          break;
        }
        const delayMs = await getBulkApplyDelayMs();
        console.log(`⏳ Background: Waiting ${Math.round(delayMs / 1000)}s before next job (human-pacing)...`);
        await interruptibleDelay(delayMs);
      }
    } catch (err: any) {
      state.results[i] = { ...state.results[i], status: 'failed', error: err.message, duration: Date.now() - jobStart };
      await chrome.storage.local.set({ bulkApplyState: state });
      if (tabId) {
        try { await chrome.tabs.remove(tabId); } catch {}
      }
    }
  }

  } finally {
    state.isRunning = false;
    state.shouldStop = false;
    state.currentJobId = '';
    state.currentJobTitle = '';
    state.currentJobCompany = '';
    await chrome.storage.local.set({ bulkApplyState: state });
    bulkApplyRunning = false;
    shouldStopRequested = false;

    const applied = state.results.filter(r => r.status === 'applied').length;
    const failed = state.results.filter(r => r.status === 'failed').length;
    const skipped = state.results.filter(r => r.status === 'skipped').length;
    console.log(`🏁 Background: Bulk apply complete. ${applied} applied, ${failed} failed, ${skipped} skipped out of ${jobs.length}`);

    if (originalTabId) {
      try { await chrome.tabs.update(originalTabId, { active: true }); } catch {}
    }
  }
}

// ============================================
// MESSAGE HANDLER
// ============================================

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  console.log('Background received message:', request.action);

  // ---- Debug relay from content script ----
  if (request.action === '_debug') {
    console.log('🔬 Content:', request.msg);
    return false;
  }

  // ---- Keepalive from content script (prevents MV3 SW death during form automation) ----
  if (request.action === '_keepalive') {
    return false;
  }

  // Forward LinkedIn page work to a content script, re-injecting after extension reload.
  if (request.action === 'fetchJobDescriptions') {
    sendToLinkedInTab(
      { action: 'fetchJobDescriptions', jobIds: request.jobIds },
      linkedInTabIdFromSender(sender, request.tabId),
      // Reloading LinkedIn would destroy the in-page iframe UI.
      { allowReload: !sender.tab },
    ).then(sendResponse);
    return true;
  }

  if (request.action === 'rankJobs') {
    fetch(`${API_BASE}/api/jobs/rank`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visitorId: request.visitorId, jobs: request.jobs }),
    })
      .then(response => {
        if (response.ok) return response.json();
        throw new Error(`API returned ${response.status}`);
      })
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === '_descriptionProgress') {
    chrome.storage.local.set({
      _descriptionProgress: { fetched: request.fetched, total: request.total },
    });
    return false;
  }

  // ---- Salary enrichment ----
  if (request.action === 'enrichSalary') {
    fetch(`${API_BASE}/api/enrich-salary`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobs: request.jobs }),
    })
      .then(response => {
        if (response.ok) return response.json();
        throw new Error(`API returned ${response.status}`);
      })
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  // ---- LinkedIn API forwarding ----
  if (request.action === 'searchLinkedInJobs' || request.action === 'getJobDetails') {
    sendToLinkedInTab(
      request,
      linkedInTabIdFromSender(sender, request.tabId),
      { allowReload: !sender.tab },
    ).then(sendResponse);
    return true;
  }

  // ---- Profile save ----
  if (request.action === 'profile_save') {
    fetch(`${API_BASE}/api/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request.data),
    })
      .then(r => r.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // ---- Profile get ----
  if (request.action === 'profile_get') {
    fetch(`${API_BASE}/api/profile/${request.visitorId}`)
      .then(r => r.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // ---- Resume upload ----
  if (request.action === 'profile_uploadResume') {
    try {
      const byteCharacters = atob(request.fileBase64);
      const byteNumbers = new Array(byteCharacters.length);
      for (let i = 0; i < byteCharacters.length; i++) {
        byteNumbers[i] = byteCharacters.charCodeAt(i);
      }
      const byteArray = new Uint8Array(byteNumbers);
      const blob = new Blob([byteArray], { type: request.fileType || 'application/pdf' });

      const formData = new FormData();
      formData.append('visitorId', request.visitorId);
      formData.append('resume', blob, request.fileName || 'resume.pdf');

      fetch(`${API_BASE}/api/profile/resume`, {
        method: 'POST',
        body: formData,
      })
        .then(r => r.json())
        .then(data => sendResponse(data))
        .catch(err => sendResponse({ success: false, error: err.message }));
    } catch (err: any) {
      sendResponse({ success: false, error: 'Failed to process file: ' + err.message });
    }
    return true;
  }

  // ---- Answer lookup ----
  if (request.action === 'easyApply_lookupAnswer') {
    fetch(`${API_BASE}/api/questions/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        visitorId: request.visitorId,
        questionText: request.questionText,
        questionType: request.questionType,
        options: request.options,
      }),
    })
      .then(r => r.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // ---- Answer save ----
  if (request.action === 'easyApply_saveAnswer') {
    fetch(`${API_BASE}/api/questions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        visitorId: request.visitorId,
        questionText: request.questionText,
        questionType: request.questionType,
        answer: request.answer,
        answerSource: request.answerSource,
      }),
    })
      .then(r => r.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // ---- Get all questions ----
  if (request.action === 'questions_getAll') {
    fetch(`${API_BASE}/api/questions/${request.visitorId}`)
      .then(r => r.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // ---- Delete question ----
  if (request.action === 'questions_delete') {
    fetch(`${API_BASE}/api/questions/${request.questionId}`, { method: 'DELETE' })
      .then(r => r.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // ============================================
  // APPLY ORCHESTRATION
  // ============================================

  // Single job apply (from job card click) — fire-and-forget
  // Background writes result to chrome.storage; popup picks it up via onChanged.
  if (request.action === 'autoApplyToJob') {
    sendResponse({ acknowledged: true });
    handleApplyToJob(request.jobId, request.visitorId)
      .then(result => {
        const storagePayload = {
          lastSingleApplyResult: {
            ...result,
            jobId: request.jobId,
            jobTitle: request.jobTitle,
            timestamp: Date.now(),
          },
        };
        console.log(`📦 Background: Writing lastSingleApplyResult to storage:`, JSON.stringify(storagePayload.lastSingleApplyResult));
        chrome.storage.local.set(storagePayload);
      })
      .catch(err => {
        const errorPayload = {
          success: false,
          error: err.message,
          jobId: request.jobId,
          jobTitle: request.jobTitle,
          timestamp: Date.now(),
        };
        console.log(`📦 Background: Writing error lastSingleApplyResult:`, JSON.stringify(errorPayload));
        chrome.storage.local.set({ lastSingleApplyResult: errorPayload });
      });
    return false;
  }

  // Apply on current tab (Bug 2 fix)
  if (request.action === 'autoApplyCurrentTab') {
    handleApplyOnCurrentTab(request.visitorId)
      .then(result => {
        chrome.storage.local.set({
          lastSingleApplyResult: {
            ...result,
            jobTitle: 'Current Job',
            timestamp: Date.now(),
          },
        });
        sendResponse(result);
      })
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  // Resume apply on a specific tab (after user provides missing input)
  // Fire-and-forget: writes result to lastSingleApplyResult storage.
  // Includes loop detection: if the same needsInput field comes back,
  // the user's answer was rejected by LinkedIn — fail instead of looping.
  if (request.action === 'resumeApplyOnTab') {
    sendResponse({ acknowledged: true });
    const { tabId, visitorId: vid, jobId, jobTitle, previousField, answerOverride } = request;
    sendApplyAndWaitForComplete(tabId, vid, 120000, answerOverride)
      .then(result => {
        // Loop detection: same field asked again means the answer didn't work
        if (result?.needsInput && previousField && result.needsInput.field === previousField) {
          console.log(`🔄 Background: Loop detected — "${previousField}" asked again. Failing.`);
          const failPayload = {
            success: false,
            error: `LinkedIn rejected your answer for "${previousField}". Try applying manually.`,
            jobId, jobTitle, timestamp: Date.now(),
          };
          chrome.storage.local.set({ lastSingleApplyResult: failPayload });
          try { chrome.tabs.remove(tabId); } catch {}
          return;
        }

        const payload = { ...result, jobId, jobTitle, tabId: result?.needsInput ? tabId : undefined, timestamp: Date.now() };
        console.log('📦 Background: resumeApplyOnTab result:', JSON.stringify(payload));

        // If successful, persist status and close the tab
        if (result?.success && jobId) {
          persistJobStatus(jobId, JOB_STATUS.applied).then(() => {
            chrome.storage.local.set({ lastSingleApplyResult: payload });
          });
          try { chrome.tabs.remove(tabId); } catch {}
        } else {
          chrome.storage.local.set({ lastSingleApplyResult: payload });
          // Keep tab open if needsInput again
          if (!result?.needsInput) {
            try { chrome.tabs.remove(tabId); } catch {}
          }
        }
      })
      .catch(err => {
        chrome.storage.local.set({
          lastSingleApplyResult: {
            success: false, error: err.message, jobId, jobTitle, timestamp: Date.now(),
          },
        });
      });
    return false;
  }

  // Bulk apply — start
  if (request.action === 'startBulkApply') {
    sendResponse({ acknowledged: true });
    handleBulkApply(request.jobs, request.visitorId);
    return false;
  }

  // Bulk apply — stop
  if (request.action === 'stopBulkApply') {
    if (bulkApplyRunning) {
      shouldStopRequested = true;
    }
    chrome.storage.local.get('bulkApplyState', (result) => {
      const state = result.bulkApplyState as BulkApplyStorageState | undefined;
      if (state) {
        if (bulkApplyRunning) {
          state.shouldStop = true;
        } else {
          state.isRunning = false;
          state.shouldStop = false;
          state.currentJobId = '';
          state.currentJobTitle = '';
          state.currentJobCompany = '';
        }
        chrome.storage.local.set({ bulkApplyState: state });
      }
      sendResponse({ acknowledged: true });
    });
    return true;
  }

  // Forward Easy Apply actions to content script (legacy)
  if (request.action === 'easyApply_start' || request.action === 'easyApply_close') {
    chrome.tabs.query({ active: true, url: '*://www.linkedin.com/*' }, (tabs) => {
      if (tabs[0]?.id) {
        chrome.tabs.sendMessage(tabs[0].id, request, (response) => {
          if (chrome.runtime.lastError) {
            sendResponse({ success: false, error: chrome.runtime.lastError.message });
          } else {
            sendResponse(response);
          }
        });
      } else {
        sendResponse({ success: false, error: 'Please open a LinkedIn job page first' });
      }
    });
    return true;
  }

  return false;
});

// Extension lifecycle
chrome.runtime.onInstalled.addListener((details) => {
  console.log('Extension installed:', details.reason);
});
