/**
 * Easy Apply Controller
 * Automates LinkedIn Easy Apply form filling
 */

import { APPLY_OUTCOME, PAGE_STATE, isAppliedLabel, isEasyApplyLabel } from '../../constants/apply';
import { SELECTORS } from './selectors';
import { applyResultFromPage, detectJobPageState } from './pageState';

interface FormField {
  id: string;
  label: string;
  type: 'text' | 'select' | 'radio' | 'checkbox' | 'textarea' | 'file' | 'typeahead';
  required: boolean;
  options?: string[];
  element: HTMLElement;
  currentValue?: string;
  /** True when label came from placeholder/aria only (no associated label element). */
  labelFromPlaceholder?: boolean;
}

const GENERIC_FIELD_LABELS = new Set([
  'search',
  'search...',
  'type to search',
  'search location',
  'search for location',
]);

function isGenericFieldLabel(label: string): boolean {
  const normalized = label.trim().toLowerCase().replace(/\.+$/, '');
  return GENERIC_FIELD_LABELS.has(normalized);
}

function isLocationFieldLabel(label: string): boolean {
  const lower = label.toLowerCase();
  return /\b(city|location|loc\b|address|where do you live)\b/.test(lower);
}

/** Typeaheads expect short entity search terms, not prose answers. */
function isValidTypeaheadAnswer(answer: string): boolean {
  const trimmed = answer.trim();
  if (!trimmed || trimmed.length > 50) return false;
  if (trimmed.split(/\s+/).length > 6) return false;
  return true;
}

function resolveFieldLabel(
  input: HTMLInputElement | HTMLTextAreaElement,
  fallback: string,
): { label: string; labelFromPlaceholder: boolean } {
  const labelFor = input.id ? document.querySelector(`label[for="${input.id}"]`) : null;
  const parentLabel = input.closest('label');
  const ariaLabel = input.getAttribute('aria-label')?.trim() || '';
  const realLabel = labelFor?.textContent?.trim() || parentLabel?.textContent?.trim() || ariaLabel;
  const placeholder = input.placeholder?.trim() || '';
  if (realLabel) {
    return { label: realLabel, labelFromPlaceholder: false };
  }
  if (placeholder) {
    return { label: placeholder, labelFromPlaceholder: true };
  }
  return { label: fallback, labelFromPlaceholder: true };
}

const APPLY_STEP_BUTTON = /^(next|continue|continue to next step|review|review your application|submit|submit application)$/i;

/**
 * Current LinkedIn UI renders Easy Apply in a native <dialog> with hashed class
 * names and no role attribute. Other dialogs exist, so require an apply step button.
 */
function isNativeApplyDialog(el: Element): boolean {
  if (el.tagName !== 'DIALOG' || el.getBoundingClientRect().width < 50) return false;
  return Array.from(el.querySelectorAll('button')).some(btn =>
    APPLY_STEP_BUTTON.test(btn.textContent?.trim() || '') ||
    APPLY_STEP_BUTTON.test(btn.getAttribute('aria-label')?.trim() || ''),
  );
}

function findNativeApplyDialog(): HTMLElement | null {
  return Array.from(document.querySelectorAll('dialog')).find(isNativeApplyDialog) || null;
}

function radioLabelText(radio: Element): string {
  const input = radio as HTMLInputElement;
  return input.labels?.[0]?.textContent?.trim() ||
    input.nextElementSibling?.textContent?.trim() ||
    input.value;
}

/** True when an element is the Easy Apply modal/form — not a random LinkedIn dialog or search UI. */
function isEasyApplyContainer(el: Element | null): boolean {
  if (!el) return false;
  if (isNativeApplyDialog(el)) return true;

  const hasEasyApplyMarkers = (root: ParentNode): boolean => {
    if (root.querySelector('[data-test-modal-id="easy-apply-modal"]')) return true;
    if (root.querySelector('.jobs-easy-apply-modal, .jobs-easy-apply-content')) return true;
    if (root.querySelector('button[data-easy-apply-next-button]')) return true;
    if (root.querySelector('button[aria-label="Submit application"]')) return true;
    if (root.querySelector('.jobs-easy-apply-footer, .jobs-easy-apply-form-section__footer')) return true;

    const formElements = root.querySelectorAll('.fb-dash-form-element');
    for (const fe of formElements) {
      const label = fe.querySelector('label')?.textContent?.trim() || '';
      if (label && !isGenericFieldLabel(label)) return true;
    }

    // SDUI full-page apply — form may be loading before fb-dash markers appear
    if (window.location.href.includes('/apply')) {
      if (root.querySelector('button[data-easy-apply-next-button], button[aria-label="Submit application"]')) return true;
      if (root.querySelector('form input, form select, form textarea')) return true;
    }

    // Modal overlay shell visible while form is still rendering
    if (root.querySelector('[data-test-modal-id="easy-apply-modal"], .jobs-easy-apply-modal')) return true;

    return false;
  };

  const htmlEl = el as HTMLElement;
  if (htmlEl.getBoundingClientRect().width < 50) return false;

  let node: Element | null = htmlEl;
  while (node) {
    if (hasEasyApplyMarkers(node)) return true;
    node = node.parentElement;
  }
  return hasEasyApplyMarkers(htmlEl);
}

/** DOM root to search for apply buttons/fields — null when the modal is not actually open. */
function getApplySearchRoot(): Element | ShadowRoot | Document | null {
  const nativeDialog = findNativeApplyDialog();
  if (nativeDialog) return nativeDialog;

  if (currentShadowRoot) {
    const host = currentShadowRoot.host as Element;
    if (isEasyApplyContainer(host) || isEasyApplyContainer(currentShadowRoot.querySelector('[role="dialog"]'))) {
      return currentShadowRoot;
    }
  }

  const candidates = [
    document.querySelector('[data-test-modal-id="easy-apply-modal"]'),
    document.querySelector('.jobs-easy-apply-modal'),
    document.querySelector('.jobs-easy-apply-content'),
    ...Array.from(document.querySelectorAll('.artdeco-modal, [role="dialog"]')),
  ];
  for (const candidate of candidates) {
    if (candidate && isEasyApplyContainer(candidate)) {
      return candidate as HTMLElement;
    }
  }

  if (window.location.href.includes('/apply')) {
    const sduiRoot = document.querySelector('.jobs-easy-apply-content, main form, main');
    if (sduiRoot) {
      if (isEasyApplyContainer(sduiRoot)) return sduiRoot;
      if (sduiRoot.querySelector('input, select, textarea, .fb-dash-form-element, button[data-easy-apply-next-button]')) {
        return sduiRoot;
      }
    }
  }

  return null;
}

interface AutoApplyResult {
  success: boolean;
  error?: string;
  questionsAnswered?: number;
  needsInput?: {
    field: string;
    type: string;
    options?: string[];
  };
  canResume?: boolean;
  navigatingTo?: string; // URL to navigate to for SDUI flow
}

// Utility to wait
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function getJobIdFromUrl(url = window.location.href): string | null {
  const match = url.match(/\/jobs\/view\/(\d+)/);
  return match ? match[1] : null;
}

function buildSduiApplyUrl(jobId: string): string {
  return `https://www.linkedin.com/jobs/view/${jobId}/apply/?openSDUIApplyFlow=true`;
}

function sduiNavigationResult(applyUrl: string): AutoApplyResult {
  return { success: false, error: APPLY_OUTCOME.navigationToApplyPage, navigatingTo: applyUrl };
}

/** Poll until the apply form is present (modal or SDUI page). */
async function waitForApplyContext(maxWait = 10000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < maxWait) {
    if (getApplySearchRoot()) return true;
    if (window.location.href.includes('/apply') && document.querySelector(
      '.jobs-easy-apply-content, .fb-dash-form-element, button[data-easy-apply-next-button], form input, form select',
    )) {
      return true;
    }
    await sleep(400);
  }
  return false;
}

function resolveApplyUrlFromButton(btn: HTMLElement): string | null {
  const href =
    btn.getAttribute('href') ||
    btn.querySelector('a[href*="/apply"]')?.getAttribute('href') ||
    '';
  if (href.includes('/apply')) {
    return href.startsWith('http') ? href : `https://www.linkedin.com${href}`;
  }
  return null; // Plain button — clicking it opens the modal on this page
}

// Utility to wait for element with multiple selector fallbacks
async function waitForElement(selector: string, timeout = 5000): Promise<HTMLElement | null> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const element = document.querySelector(selector) as HTMLElement;
      if (element) {
        const style = window.getComputedStyle(element);
        const isVisible = style.display !== 'none' && style.visibility !== 'hidden';
        if (isVisible) {
          console.log(`✅ Found element via: ${selector}`);
          return element;
        }
      }
    } catch (e) {
      // Invalid selector, skip
    }
    await sleep(200);
  }
  return null;
}

// Re-export for potential use
void waitForElement;

// ============================================
// CONTENT-SCRIPT INJECTED MISSING INPUT MODAL (Bug 3)
// Shows directly on LinkedIn page — works whether popup is open or not.
// Returns user's answer or null (skip/timeout).
// ============================================

// Global reference to the Shadow DOM root where the modal lives
let currentShadowRoot: ShadowRoot | null = null;

// Find a button by text content (case-insensitive)
// Searches both main document and Shadow DOM
function findButtonByText(texts: string[], searchRoot?: Element | ShadowRoot | Document): HTMLElement | null {
  // With a search root, look only there: "Next"/"Continue" also match page buttons.
  const roots: (Element | ShadowRoot | Document)[] = searchRoot
    ? [searchRoot]
    : currentShadowRoot ? [currentShadowRoot, document] : [document];

  for (const root of roots) {
    const allButtons = root.querySelectorAll('button');
    for (const btn of allButtons) {
      const btnText = btn.textContent?.trim().toLowerCase() || '';
      const ariaLabel = btn.getAttribute('aria-label')?.toLowerCase() || '';

      for (const text of texts) {
        const searchText = text.toLowerCase();
        if (btnText === searchText || btnText.includes(searchText) ||
            ariaLabel.includes(searchText)) {
          // Make sure it's visible
          if ((btn as HTMLElement).offsetParent !== null) {
            console.log(`✅ Found button "${text}" via text/aria in ${root === document ? 'document' : 'shadow root'}`);
            return btn as HTMLElement;
          }
        }
      }
    }
  }
  return null;
}

// Find Next button — only inside the Easy Apply modal, never page-level primary buttons
function findNextButton(): HTMLElement | null {
  const root = getApplySearchRoot();
  if (!root) return null;

  const selectors = [
    'button[data-easy-apply-next-button]',
    'button[aria-label="Continue to next step"]',
    'button[aria-label="Next"]',
    'footer button.artdeco-button--primary',
  ];

  for (const selector of selectors) {
    const btn = (root as ParentNode).querySelector(selector) as HTMLElement;
    if (btn && btn.offsetParent !== null) {
      console.log(`✅ Found Next button via: ${selector}`);
      return btn;
    }
  }

  return findButtonByText(['next', 'continue'], root as Element);
}

// Find Submit button — only inside the Easy Apply modal
function findSubmitButton(): HTMLElement | null {
  const root = getApplySearchRoot();
  if (!root) return null;

  const selectors = [
    'button[aria-label="Submit application"]',
    'button[aria-label="Submit"]',
  ];

  for (const selector of selectors) {
    const btn = (root as ParentNode).querySelector(selector) as HTMLElement;
    if (btn && btn.offsetParent !== null) {
      console.log(`✅ Found Submit button via: ${selector}`);
      return btn;
    }
  }

  return findButtonByText(['submit application'], root as Element);
}

// Find modal or apply form using multiple strategies
// LinkedIn uses both traditional modals AND full-page SDUI apply flows
function findModal(): HTMLElement | null {
  const nativeDialog = findNativeApplyDialog();
  if (nativeDialog) {
    console.log('✅ Found Easy Apply <dialog>');
    return nativeDialog;
  }

  // DEBUG: Log what we can find
  console.log('🔍 findModal() - Checking DOM for modal elements...');

  // RAW CHECK: Does the HTML even contain modal-related strings?
  const bodyHTML = document.body.innerHTML;
  console.log('  RAW HTML contains "easy-apply-modal":', bodyHTML.includes('easy-apply-modal'));
  console.log('  RAW HTML contains "data-test-modal":', bodyHTML.includes('data-test-modal'));
  console.log('  RAW HTML contains "artdeco-modal":', bodyHTML.includes('artdeco-modal'));

  // Check for Shadow DOM elements that might contain the modal
  const allElements = document.querySelectorAll('*');
  let shadowRoots = 0;
  let modalInShadow: HTMLElement | null = null;

  for (const el of allElements) {
    if ((el as any).shadowRoot) {
      shadowRoots++;
      const shadow = (el as any).shadowRoot as ShadowRoot;
      const shadowModal = shadow.querySelector('[data-test-modal-id="easy-apply-modal"], .jobs-easy-apply-modal, .jobs-easy-apply-content, [role="dialog"]');
      if (shadowModal && isEasyApplyContainer(shadowModal)) {
        console.log('  🔔 Found Easy Apply modal inside Shadow DOM!', el.tagName, el.className);
        modalInShadow = shadowModal as HTMLElement;
        currentShadowRoot = shadow;
        console.log('  📌 Stored Shadow DOM root for button searches');
      }
    }
  }
  console.log('  Elements with shadowRoot:', shadowRoots);

  if (modalInShadow) {
    return modalInShadow;
  }

  console.log('  [data-test-modal]:', !!document.querySelector('[data-test-modal]'));
  console.log('  [data-test-modal-id="easy-apply-modal"]:', !!document.querySelector('[data-test-modal-id="easy-apply-modal"]'));
  console.log('  .jobs-easy-apply-modal:', !!document.querySelector('.jobs-easy-apply-modal'));
  console.log('  .artdeco-modal:', document.querySelectorAll('.artdeco-modal').length);
  console.log('  [role="dialog"]:', document.querySelectorAll('[role="dialog"]').length);
  console.log('  .artdeco-modal-overlay:', document.querySelectorAll('.artdeco-modal-overlay').length);

  // Log all elements with "modal" in class name
  const allModalElements = document.querySelectorAll('[class*="modal"]');
  console.log('  Elements with "modal" in class:', allModalElements.length);
  if (allModalElements.length > 0 && allModalElements.length < 10) {
    allModalElements.forEach((el, i) => {
      console.log(`    [${i}] ${el.tagName}.${el.className.split(' ').slice(0, 3).join('.')}`);
    });
  }

  // Log all dialogs
  const allDialogs = document.querySelectorAll('[role="dialog"]');
  if (allDialogs.length > 0) {
    allDialogs.forEach((el, i) => {
      const htmlEl = el as HTMLElement;
      const rect = htmlEl.getBoundingClientRect();
      console.log(`    dialog[${i}]: ${rect.width}x${rect.height}, hasForm: ${!!el.querySelector('form')}, class: ${el.className.substring(0, 50)}`);
    });
  }

  // Strategy 1a: Easy Apply modal via data-test-modal-id (definitive marker)
  const easyApplyOverlay = document.querySelector('[data-test-modal-id="easy-apply-modal"]') as HTMLElement;
  if (easyApplyOverlay && isEasyApplyContainer(easyApplyOverlay)) {
    const dialog = easyApplyOverlay.querySelector('[role="dialog"], .artdeco-modal, .jobs-easy-apply-modal') as HTMLElement;
    console.log('✅ Found Easy Apply modal via data-test-modal-id');
    return dialog || easyApplyOverlay;
  }

  // Strategy 2: .jobs-easy-apply-modal directly
  const jobsModal = document.querySelector('.jobs-easy-apply-modal') as HTMLElement;
  if (jobsModal && isEasyApplyContainer(jobsModal)) {
    const rect = jobsModal.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      console.log('✅ Found modal via .jobs-easy-apply-modal');
      return jobsModal;
    }
  }

  // Strategy 3: artdeco-modal only when it contains Easy Apply markers
  const artdecoModals = document.querySelectorAll('.artdeco-modal');
  for (const modal of artdecoModals) {
    const htmlEl = modal as HTMLElement;
    if (!isEasyApplyContainer(htmlEl)) continue;
    const rect = htmlEl.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      console.log('✅ Found Easy Apply modal via .artdeco-modal');
      return htmlEl;
    }
  }

  // Strategy 4: role="dialog" only when it contains Easy Apply markers
  const dialogs = document.querySelectorAll('[role="dialog"]');
  for (const dialog of dialogs) {
    const htmlEl = dialog as HTMLElement;
    if (!isEasyApplyContainer(htmlEl)) continue;
    const rect = htmlEl.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      console.log('✅ Found Easy Apply modal via [role="dialog"]');
      return htmlEl;
    }
  }

  // Strategy 5: SDUI full-page apply flow
  if (window.location.href.includes('/apply')) {
    const sduiRoot = document.querySelector('.jobs-easy-apply-content, main form') as HTMLElement;
    if (sduiRoot && isEasyApplyContainer(sduiRoot)) {
      console.log('✅ Found SDUI apply form');
      return sduiRoot;
    }
  }

  console.log('❌ No Easy Apply modal/form found');
  return null;
}

/**
 * Main Easy Apply Controller
 */
export class EasyApplyController {
  private visitorId: string;
  private isRunning = false;

  constructor(visitorId: string) {
    this.visitorId = visitorId;
  }

  /**
   * Find Easy Apply button on the page using multiple strategies
   * LinkedIn uses both <button> and <a> elements for Easy Apply
   */
  private findEasyApplyButton(): HTMLElement | null {
    // Strategy 1: Find by aria-label (works for both button and anchor)
    const ariaSelectors = [
      '[aria-label="Easy Apply to this job"]',
      '[aria-label*="Easy Apply"]',
      '[aria-label*="Candidature simplifiée"]',
      '[data-view-name="job-apply-button"]',
    ];

    for (const selector of ariaSelectors) {
      const element = document.querySelector(selector) as HTMLElement;
      if (!element) continue;
      const label = `${element.textContent || ''} ${element.getAttribute('aria-label') || ''}`;
      if (isAppliedLabel(label) || !isEasyApplyLabel(label)) continue;
      console.log(`Found Easy Apply element via aria selector: ${selector}`);
      return element;
    }

    // Strategy 2: Direct button/anchor selectors (new and old LinkedIn UI)
    const selectors = [
      SELECTORS.easyApplyAnchor,
      SELECTORS.easyApplyAnchorAlt,
      SELECTORS.easyApplyAnchorHref,
      SELECTORS.easyApplyButton,
      SELECTORS.easyApplyButtonAlt,
      SELECTORS.jobDetailApplyButton,
      '.jobs-apply-button',
      'button.jobs-apply-button--top-card',
      'a[href*="/apply/"]',
    ];

    for (const selector of selectors) {
      const btn = document.querySelector(selector) as HTMLElement;
      if (btn) {
        // Verify it's an Easy Apply button by checking text or aria
        const text = btn.textContent?.toLowerCase() || '';
        const ariaLabel = btn.getAttribute('aria-label')?.toLowerCase() || '';
        if (isAppliedLabel(`${text} ${ariaLabel}`)) continue;
        if (isEasyApplyLabel(`${text} ${ariaLabel}`)) {
          console.log(`Found Easy Apply button via selector: ${selector}`);
          return btn;
        }
      }
    }

    // Strategy 3: Find by text content in buttons
    const allButtons = document.querySelectorAll('button');
    for (const btn of allButtons) {
      const text = btn.textContent?.trim().toLowerCase() || '';
      if (text === 'easy apply' || text.includes('easy apply') || text.includes('candidature simplifiée')) {
        console.log('Found Easy Apply button via button text content');
        return btn as HTMLElement;
      }
    }

    // Strategy 4: Find by text content in anchors (new LinkedIn UI)
    const allAnchors = document.querySelectorAll('a');
    for (const anchor of allAnchors) {
      const text = anchor.textContent?.trim().toLowerCase() || '';
      const href = anchor.getAttribute('href') || '';
      if (isEasyApplyLabel(text) && !href.includes('offsite')) {
        console.log('Found Easy Apply anchor via text/href');
        return anchor as HTMLElement;
      }
    }

    // Strategy 5: Find by span inside any clickable element
    const spans = document.querySelectorAll('button span, a span');
    for (const span of spans) {
      if (span.textContent?.trim().toLowerCase() === 'easy apply') {
        console.log('Found Easy Apply via span text');
        const parent = span.closest('button') || span.closest('a');
        return parent as HTMLElement;
      }
    }

    return null;
  }

  /**
   * Apply to a specific job by navigating to it first
   */
  async applyToJob(jobId: string): Promise<AutoApplyResult> {
    console.log(`🎯 Applying to job: ${jobId}`);

    // Navigate to the job page
    const jobUrl = `https://www.linkedin.com/jobs/view/${jobId}`;
    window.location.href = jobUrl;

    // Wait for page to load
    await sleep(3000);

    // Now start the auto-apply
    return this.startAutoApply();
  }

  /**
   * Start auto-apply process for current job
   */
  async startAutoApply(answerOverride?: { field: string; value: string }): Promise<AutoApplyResult> {
    if (this.isRunning) {
      return { success: false, error: 'Auto-apply already in progress' };
    }

    this.isRunning = true;
    let questionsAnswered = 0;

    // Keep the MV3 service worker alive during form automation.
    // Chrome kills the SW after ~30s of inactivity. This heartbeat
    // ensures the SW stays alive to receive our easyApply_complete message.
    const keepalive = setInterval(() => {
      try { chrome.runtime.sendMessage({ action: '_keepalive' }); } catch {}
    }, 20000);

    // CRITICAL: Reset Shadow DOM reference at the start of each application
    // This prevents stale references from previous applications causing issues
    currentShadowRoot = null;
    console.log('🔄 Reset currentShadowRoot to null for fresh start');

    try {
      console.log('🚀 Starting Easy Apply automation');
      console.log('📍 Current URL:', window.location.href);

      const terminal = applyResultFromPage();
      if (terminal) return terminal;

      // Check if we're already on an apply page (SDUI flow)
      const isApplyPage = window.location.href.includes('/apply');
      console.log(`Is apply page: ${isApplyPage}`);

      // Step 1: Check if modal/form is already available
      let modal = findModal();
      console.log(`Initial modal/form check: ${modal ? 'FOUND' : 'NOT FOUND'}`);

      // If we're on an apply page and found a form, we can proceed directly
      if (isApplyPage && modal) {
        console.log('📋 Already on apply page with form, proceeding to fill');
      } else if (!modal) {
        const blocked = applyResultFromPage();
        if (blocked) return blocked;

        // Step 2: Find and click Easy Apply button (legacy modal flow fallback)
        const easyApplyBtn = this.findEasyApplyButton();
        if (!easyApplyBtn) {
          // If we're on an apply page but couldn't find the form, wait a bit more
          if (isApplyPage) {
            console.log('⏳ On apply page but form not ready, waiting...');
            await sleep(2000);
            modal = findModal();
            if (!modal) {
              return applyResultFromPage() || { success: false, error: 'Application form not found on apply page. Try refreshing.' };
            }
          } else {
            return applyResultFromPage() || { success: false, error: 'Easy Apply button not found. Make sure you are on a job page with Easy Apply.' };
          }
        } else {
          console.log(`Found Easy Apply element: ${easyApplyBtn.tagName}, text: "${easyApplyBtn.textContent?.trim().substring(0, 30)}"`);
          console.log(`  href: ${easyApplyBtn.getAttribute('href')}`);
          console.log(`  aria-label: ${easyApplyBtn.getAttribute('aria-label')}`);

          // Check if this is an SDUI anchor (new LinkedIn flow that navigates to a separate apply page)
          const applyUrl = resolveApplyUrlFromButton(easyApplyBtn);
          if (applyUrl) {
            console.log('📋 SDUI flow detected from button — navigating to', applyUrl);
            return sduiNavigationResult(applyUrl);
          }

          console.log('🖱️ Clicking Easy Apply button using multiple strategies...');
          easyApplyBtn.scrollIntoView({ block: 'center', behavior: 'auto' });
          await sleep(300);
          const urlBeforeClick = window.location.href;

          // Set up MutationObserver to detect modal being added to DOM
          let modalDetected = false;
          let modalElement: HTMLElement | null = null;
          const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
              // Log ALL mutations for debugging
              if (mutation.addedNodes.length > 0) {
                console.log(`🔔 MutationObserver: ${mutation.addedNodes.length} nodes added`);
              }
              for (const node of mutation.addedNodes) {
                if (node instanceof HTMLElement) {
                  console.log(`   Added: ${node.tagName} class="${(node.className || '').substring?.(0, 60)}"`);
                  // Check if modal was added
                  if (node.matches?.('dialog, [data-test-modal], .jobs-easy-apply-modal, .artdeco-modal, [role="dialog"]') ||
                      node.querySelector?.('dialog, [data-test-modal], .jobs-easy-apply-modal, .artdeco-modal, [role="dialog"]')) {
                    console.log('🔔🔔🔔 MODAL ELEMENT DETECTED IN DOM!');
                    modalDetected = true;
                    modalElement = node.matches?.('dialog, [data-test-modal], .jobs-easy-apply-modal, .artdeco-modal, [role="dialog"]')
                      ? node
                      : node.querySelector('dialog, [data-test-modal], .jobs-easy-apply-modal, .artdeco-modal, [role="dialog"]') as HTMLElement;
                  }
                }
              }
            }
          });
          // Observe EVERYTHING - body AND documentElement
          observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });

          // Strategy 1: Native .click() method
          console.log('  Strategy 1: Native click()');
          easyApplyBtn.click();
          await sleep(500);

          if (!modalDetected) {
            // Strategy 2: Focus + Enter key (simulates keyboard navigation)
            console.log('  Strategy 2: Focus + Enter key');
            easyApplyBtn.focus();
            await sleep(100);
            easyApplyBtn.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
            }));
            easyApplyBtn.dispatchEvent(new KeyboardEvent('keyup', {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
            }));
            await sleep(500);
          }

          if (!modalDetected) {
            // Strategy 3: Full mouse event sequence (mousedown -> mouseup -> click)
            console.log('  Strategy 3: Full mouse event sequence');
            const rect = easyApplyBtn.getBoundingClientRect();
            const centerX = rect.left + rect.width / 2;
            const centerY = rect.top + rect.height / 2;

            const mouseEventInit = {
              bubbles: true,
              cancelable: true,
              view: window,
              button: 0,
              buttons: 1,
              clientX: centerX,
              clientY: centerY,
              screenX: centerX,
              screenY: centerY,
            };

            easyApplyBtn.dispatchEvent(new MouseEvent('mousedown', mouseEventInit));
            await sleep(50);
            easyApplyBtn.dispatchEvent(new MouseEvent('mouseup', mouseEventInit));
            await sleep(50);
            easyApplyBtn.dispatchEvent(new MouseEvent('click', mouseEventInit));
            await sleep(500);
          }

          if (!modalDetected && easyApplyBtn.tagName === 'A') {
            // Strategy 4: Click inner span element
            console.log('  Strategy 4: Click inner span');
            const innerSpan = easyApplyBtn.querySelector('span');
            if (innerSpan) {
              (innerSpan as HTMLElement).click();
              await sleep(500);
            }
          }

          // DON'T stop observing yet - keep watching for a bit longer
          console.log(`  MutationObserver result so far: modalDetected = ${modalDetected}`);

          // If we caught the modal via observer, use it directly
          if (modalDetected && modalElement) {
            if (isEasyApplyContainer(modalElement)) {
              console.log('✅ Using modal element captured by MutationObserver');
              observer.disconnect();
              modal = modalElement;
            } else {
              console.log('⚠️ MutationObserver found a dialog but it is not Easy Apply — ignoring');
              observer.disconnect();
              modalDetected = false;
              modalElement = null;
            }
          } else {
            // CRITICAL DEBUG: Can we even access the DOM at all?
            const totalElements = document.querySelectorAll('*').length;
            console.log(`  🔬 Total elements in DOM: ${totalElements}`);

            // Check overlay container directly
            const overlayContainer = document.querySelector('.application-outlet__overlay-container');
            if (overlayContainer) {
              console.log(`  🔬 Found overlay container, children: ${overlayContainer.children.length}`);
              Array.from(overlayContainer.children).forEach((child, i) => {
                const el = child as HTMLElement;
                console.log(`    child[${i}]: ${el.tagName} class="${el.className?.substring(0, 50)}"`);
              });
            } else {
              console.log('  🔬 overlay container NOT found');
            }

            // Wait additional time for modal animation/rendering
            console.log('⏳ Waiting for modal to appear (keeping observer active)...');
            await sleep(2000);  // Increased wait time

            // Check observer results again
            console.log(`  MutationObserver final result: modalDetected = ${modalDetected}`);
            if (modalDetected && modalElement) {
              console.log('✅ Modal appeared during extended wait!');
              if (isEasyApplyContainer(modalElement)) {
                modal = modalElement;
              } else {
                modalDetected = false;
                modalElement = null;
              }
            }

            // Now stop observing
            observer.disconnect();
          }

          // Check if URL changed (SDUI navigation happened via click)
          if (window.location.href.includes('/apply') && !urlBeforeClick.includes('/apply')) {
            console.log('📋 Navigation to apply page detected after click');
            await waitForApplyContext(12000);
            modal = findModal();
          }

          // Try multiple times to find the modal
          if (!modal) {
            const clickOpened = await waitForApplyContext(6000);
            if (clickOpened) modal = findModal();
          }

          if (!modal) {
            for (let attempt = 1; attempt <= 10; attempt++) {
              modal = findModal();
              if (modal) {
                console.log(`✅ Modal found on attempt ${attempt}`);
                break;
              }
              console.log(`⏳ Modal not found, attempt ${attempt}/10...`);

              // Extra debug: check for any overlay or modal-like elements
              if (attempt === 5) {
                console.log('🔍 Debug dump at attempt 5:');
                console.log('  document.activeElement:', document.activeElement?.tagName, document.activeElement?.className);
                const overlays = document.querySelectorAll('[class*="overlay"]');
                console.log('  Overlay elements:', overlays.length);
                const dialogs = document.querySelectorAll('[role="dialog"]');
                console.log('  Dialog elements:', dialogs.length);
                dialogs.forEach((d, i) => {
                  const el = d as HTMLElement;
                  console.log(`    dialog[${i}]: visible=${el.offsetParent !== null}, class=${el.className.substring(0, 60)}`);
                });
              }

              await sleep(800);
            }
          }

          if (!modal) {
            // Final debug output
            console.log('❌ Modal never appeared. Final DOM state:');
            console.log('  URL:', window.location.href);
            console.log('  [data-test-modal]:', document.querySelectorAll('[data-test-modal]').length);
            console.log('  .jobs-easy-apply-modal:', document.querySelectorAll('.jobs-easy-apply-modal').length);
            console.log('  .artdeco-modal:', document.querySelectorAll('.artdeco-modal').length);
            console.log('  [role="dialog"]:', document.querySelectorAll('[role="dialog"]').length);

            // Check execution context
            console.log('  window === window.top:', window === window.top);
            console.log('  document.domain:', document.domain);
            console.log('  Number of iframes:', document.querySelectorAll('iframe').length);

            // Final raw HTML check
            const finalHTML = document.body.innerHTML;
            console.log('  FINAL RAW HTML contains "easy-apply":', finalHTML.includes('easy-apply'));
            console.log('  FINAL RAW HTML contains "modal":', finalHTML.includes('modal'));

            // Try to find ANY visible overlay/dialog-like element
            const visibleOverlays = Array.from(document.querySelectorAll('div')).filter(div => {
              const style = window.getComputedStyle(div);
              const rect = div.getBoundingClientRect();
              return (
                style.position === 'fixed' &&
                rect.width > 300 &&
                rect.height > 300 &&
                style.zIndex && parseInt(style.zIndex) > 100
              );
            });
            console.log('  Fixed divs with high z-index (possible modals):', visibleOverlays.length);
            visibleOverlays.forEach((el, i) => {
              console.log(`    [${i}]: ${el.className.substring(0, 80)}`);
            });

            const afterClick = applyResultFromPage();
            if (afterClick) return afterClick;

            // Last resort: direct SDUI navigation only for a live Easy Apply listing
            const fallbackJobId = getJobIdFromUrl();
            if (fallbackJobId && !window.location.href.includes('/apply') && detectJobPageState() === PAGE_STATE.easyApply) {
              const applyUrl = buildSduiApplyUrl(fallbackJobId);
              console.log('📋 Click did not open modal — falling back to SDUI URL:', applyUrl);
              return sduiNavigationResult(applyUrl);
            }

            return {
              success: false,
              error: 'Easy Apply modal did not open. The button was clicked but no modal appeared. This may be due to LinkedIn detecting automated interaction.',
              canResume: false
            };
          }
        }
      }

      console.log('📋 Modal opened, starting form automation');

      if (!getApplySearchRoot()) {
        return applyResultFromPage() || {
          success: false,
          error: 'Easy Apply modal did not open. No apply form detected on page.',
          questionsAnswered,
        };
      }

      // Process each step until we reach submit
      let maxSteps = 10; // Safety limit
      let currentStep = 0;

      while (currentStep < maxSteps) {
        currentStep++;

        if (!getApplySearchRoot()) {
          return {
            success: false,
            error: 'Easy Apply modal closed before form could be completed',
            questionsAnswered,
          };
        }

        try { chrome.runtime.sendMessage({ action: '_debug', msg: `Step ${currentStep} | URL: ${window.location.href}` }); } catch {}

        // Get current section type
        const sectionTitle = this.getCurrentSectionTitle();
        try { chrome.runtime.sendMessage({ action: '_debug', msg: `Step ${currentStep} section: "${sectionTitle}"` }); } catch {}

        // Check if we're on the SUCCESS/confirmation page
        // LinkedIn shows "Application sent" dialog after successful submission
        const shadowRoot = currentShadowRoot as ShadowRoot | null; // Local ref for TypeScript
        const successHeader = shadowRoot?.querySelector('h2#post-apply-modal, h3.jpac-modal-header');
        const successText = successHeader?.textContent?.toLowerCase() || '';
        if (successText.includes('application sent') || successText.includes('applied')) {
          console.log('🎉 Application submitted successfully! (detected success dialog)');

          // Click "Done" button to close the modal
          const doneBtn = findButtonByText(['done']);
          if (doneBtn) {
            console.log('🖱️ Clicking Done button to close success dialog');
            doneBtn.click();
            await sleep(500);
          }

          return { success: true, questionsAnswered };
        }

        // Check if we're on review page
        if (sectionTitle.toLowerCase().includes('review')) {
          try { chrome.runtime.sendMessage({ action: '_debug', msg: `Step ${currentStep}: REVIEW PAGE — looking for submit button...` }); } catch {}
          const submitBtn = findSubmitButton();
          try { chrome.runtime.sendMessage({ action: '_debug', msg: `Step ${currentStep}: Submit button found: ${!!submitBtn}${submitBtn ? ` text="${submitBtn.textContent?.trim().substring(0, 30)}"` : ''}` }); } catch {}

          if (submitBtn) {
            try { chrome.runtime.sendMessage({ action: '_debug', msg: `Step ${currentStep}: Clicking Submit button...` }); } catch {}
            submitBtn.click();
            // Return success immediately — don't wait to verify.
            // LinkedIn navigates/reloads the page after submit, which destroys
            // the content script. Any sleep/check after click never completes.
            // We've validated all fields and reached the review page, so
            // clicking Submit means the application is submitted.
            try { chrome.runtime.sendMessage({ action: '_debug', msg: `Step ${currentStep}: Submit clicked — returning success` }); } catch {}
            return { success: true, questionsAnswered };
          }

        }

        // Detect and fill form fields
        const fields = this.detectFormFields();
        console.log(`Found ${fields.length} form fields`);

        for (const field of fields) {
          // Skip if already filled
          if (field.currentValue && field.currentValue !== 'Select an option') {
            console.log(`Skipping already filled: ${field.label}`);
            continue;
          }

          // Check for answer override (user provided this answer via the popup modal)
          // This bypasses the bank lookup which can return wrong answers due to fuzzy matching.
          let answer: string | null = null;
          if (answerOverride && field.label === answerOverride.field) {
            answer = answerOverride.value;
            try { chrome.runtime.sendMessage({ action: '_debug', msg: `Using answerOverride for "${field.label}": "${answer}"` }); } catch {}
          } else {
            answer = await this.getAnswerForField(field);
          }
          // Relay debug to background console
          try {
            chrome.runtime.sendMessage({
              action: '_debug',
              msg: `Answer for "${field.label}" (type=${field.type}): "${answer}" | currentValue="${field.currentValue}"`,
            });
          } catch {}

          // For select fields, validate the answer matches an available option.
          // AI sometimes returns indices ("2") or free-text instead of actual
          // option values ("Yes"), which silently fails to fill the dropdown.
          let validAnswer = answer;
          if (answer && field.type === 'typeahead' && !isValidTypeaheadAnswer(answer)) {
            try {
              chrome.runtime.sendMessage({
                action: '_debug',
                msg: `Typeahead answer too long for "${field.label}" — skipping auto-fill`,
              });
            } catch {}
            validAnswer = null;
          }
          if (answer && field.type === 'select') {
            const selectEl = field.element as HTMLSelectElement;
            const matchedOpt = Array.from(selectEl.options).find(
              opt => opt.value === answer ||
                     opt.textContent?.trim().toLowerCase() === answer.toLowerCase() ||
                     opt.textContent?.trim().includes(answer) ||
                     answer.includes(opt.textContent?.trim() || '')
            );
            if (!matchedOpt) {
              try { chrome.runtime.sendMessage({ action: '_debug', msg: `Select answer "${answer}" doesn't match any option — treating as no answer` }); } catch {}
              validAnswer = null;
            }
          }

          if (validAnswer) {
            const filled = await this.fillField(field, validAnswer);
            if (!filled && field.required) {
              console.log(`⚠️ Typeahead fill failed for required field: ${field.label}`);
              return {
                success: false,
                needsInput: {
                  field: field.label,
                  type: field.type,
                  ...(field.options ? { options: field.options } : {}),
                },
                questionsAnswered,
              };
            }
            // Verify the fill stuck for selects
            if (field.type === 'select') {
              const selectEl = field.element as HTMLSelectElement;
              try { chrome.runtime.sendMessage({ action: '_debug', msg: `Select verify: value="${selectEl.value}" selectedIndex=${selectEl.selectedIndex} (wanted="${validAnswer}")` }); } catch {}
            }
            if (filled) {
              questionsAnswered++;
              console.log(`✅ Filled: ${field.label} = ${validAnswer}`);
            }
          } else if (field.required) {
            console.log(`⚠️ No valid answer for required field: ${field.label}`);
            // Return needsInput so the extension popup handles it.
            // The old showMissingInputModal blocked indefinitely on the LinkedIn
            // page, which the user might never see if they're in the popup.
            return {
              success: false,
              needsInput: {
                field: field.label,
                type: field.type,
                ...(field.options ? { options: field.options } : {}),
              },
              questionsAnswered,
            };
          }
        }

        // Handle resume selection if on resume step
        if (sectionTitle.includes('Resume')) {
          try { chrome.runtime.sendMessage({ action: '_debug', msg: `Step ${currentStep}: handling resume step...` }); } catch {}
          await this.handleResumeStep();
        }

        try { chrome.runtime.sendMessage({ action: '_debug', msg: `Step ${currentStep}: looking for Next/Submit/Review button...` }); } catch {}
        // Click Next button using the helper function
        const nextBtn = findNextButton();

        if (!nextBtn) {
          console.log('No next button found, checking for submit or review');

          // Check for review button first
          const reviewBtn = findButtonByText(['review', 'review your application'], getApplySearchRoot() || undefined);
          if (reviewBtn) {
            console.log('🖱️ Clicking Review button');
            reviewBtn.click();
            await sleep(1500);
            continue; // Go to next iteration to process review page
          }

          // Try submit button
          const submitBtn = findSubmitButton();

          if (submitBtn) {
            try { chrome.runtime.sendMessage({ action: '_debug', msg: `Step ${currentStep}: Clicking Submit (no-next path)` }); } catch {}
            submitBtn.click();
            return { success: true, questionsAnswered };
          }

          console.log('⚠️ No navigation button found - may be stuck');
          break;
        }

        try { chrome.runtime.sendMessage({ action: '_debug', msg: `Step ${currentStep}: clicking Next button` }); } catch {}
        nextBtn.click();
        await sleep(1500);

        // Check for validation errors — return needsInput so the user can fix
        // the field via the MissingInputModal instead of hard-failing
        const errors = ((getApplySearchRoot() || document) as ParentNode)
          .querySelectorAll(`${SELECTORS.errorMessage}, [aria-invalid="true"]`);
        if (errors.length > 0) {
          const errorEl = errors[0] as HTMLElement;
          const errorText = errorEl.textContent?.trim() || 'Invalid answer';
          console.log(`❌ Validation error: ${errorText}`);

          // Walk up to find the field container and its label
          const fieldContainer = errorEl.closest('.fb-dash-form-element, .jobs-easy-apply-form-element, [data-test-form-element]');
          const invalidInput = errorEl.matches('input, textarea, select') ? errorEl as HTMLInputElement : null;
          const fieldLabel = invalidInput?.labels?.[0]?.textContent?.trim() ||
            fieldContainer?.querySelector('label')?.textContent?.trim() || errorText;

          // Clear the invalid field so it can be re-filled on retry
          const input = invalidInput ||
            fieldContainer?.querySelector('input, textarea, select') as HTMLInputElement | null;
          if (input) {
            console.log(`🧹 Clearing invalid field: ${fieldLabel}`);
            input.value = '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
          }

          // Determine field type from the input element
          let fieldType = 'text';
          const options: string[] = [];
          if (input?.tagName === 'SELECT') {
            fieldType = 'select';
            Array.from((input as unknown as HTMLSelectElement).options).forEach(opt => {
              if (opt.value) options.push(opt.textContent?.trim() || opt.value);
            });
          } else if (input?.type === 'number') {
            fieldType = 'text';
          }

          return {
            success: false,
            needsInput: { field: fieldLabel, type: fieldType, ...(options.length > 0 ? { options } : {}) },
            questionsAnswered,
          };
        }
      }

      return {
        success: false,
        error: 'Easy Apply form was not completed — submit step was never reached',
        questionsAnswered,
      };

    } catch (error: any) {
      console.error('Auto-apply error:', error);
      return { success: false, error: error.message, questionsAnswered };
    } finally {
      clearInterval(keepalive);
      this.isRunning = false;
      // Reset Shadow DOM reference for clean state on next run
      currentShadowRoot = null;
      console.log('🔄 Cleanup: Reset currentShadowRoot');
    }
  }

  /**
   * Get current section title from modal
   */
  private getCurrentSectionTitle(): string {
    const root = getApplySearchRoot();
    if (!root) return '';
    const titleEl = (root as ParentNode).querySelector(SELECTORS.sectionTitle);
    return titleEl?.textContent?.trim() || '';
  }

  /**
   * Detect all form fields on current page
   */
  private detectFormFields(): FormField[] {
    const fields: FormField[] = [];
    const root = getApplySearchRoot();
    if (!root) {
      console.log('No Easy Apply container open — skipping field detection');
      return fields;
    }

    // Standard LinkedIn form elements within the apply modal only
    const formElements = (root as ParentNode).querySelectorAll(SELECTORS.formElement);
    console.log(`Found ${formElements.length} form elements in Easy Apply container`);

    formElements.forEach((element, index) => {
      const field = this.parseFormElement(element, index);
      if (field) fields.push(field);
    });

    // Broader search only inside the validated apply container
    if (fields.length === 0) {
      console.log('No fields via standard selector, trying broader search inside apply container...');
      const container = root as Element;

      container.querySelectorAll('select').forEach((select, idx) => {
        const field = this.parseSelectElement(select as HTMLSelectElement, idx);
        if (field) fields.push(field);
      });

      container.querySelectorAll('input[type="text"], input[type="tel"], input[type="number"], input[type="email"], input[type="url"], input:not([type])').forEach((input, idx) => {
        const field = this.parseInputElement(input as HTMLInputElement, fields.length + idx);
        if (field && !isGenericFieldLabel(field.label)) fields.push(field);
      });

      container.querySelectorAll('textarea').forEach((textarea, idx) => {
        const field = this.parseTextareaElement(textarea as HTMLTextAreaElement, fields.length + idx);
        if (field) fields.push(field);
      });

      const radioGroups = new Set<string>();
      container.querySelectorAll('input[type="radio"]').forEach(radio => {
        const name = (radio as HTMLInputElement).name;
        if (name && !radioGroups.has(name)) {
          radioGroups.add(name);
          const field = this.parseRadioGroup(container, name, fields.length);
          if (field) fields.push(field);
        }
      });

      console.log(`Found ${fields.length} fields via broader search`);
    }

    return fields;
  }

  /**
   * Parse a form element container
   */
  private parseFormElement(element: Element, index: number): FormField | null {
    const labelEl = element.querySelector('label');
    const label = labelEl?.textContent?.trim() || '';

    // Skip if no label
    if (!label) return null;

    const isRequired = element.querySelector(SELECTORS.requiredIndicator) !== null;
    let type: FormField['type'] = 'text';
    let inputElement: HTMLElement | null = null;
    let options: string[] | undefined;
    let currentValue: string | undefined;

    // Check for select dropdown
    const select = element.querySelector('select') as HTMLSelectElement;
    if (select) {
      type = 'select';
      inputElement = select;
      options = Array.from(select.options)
        .map(opt => opt.textContent?.trim() || '')
        .filter(text => text && text !== 'Select an option');
      currentValue = select.value;
    }
    // Check for textarea
    else if (element.querySelector('textarea')) {
      type = 'textarea';
      inputElement = element.querySelector('textarea');
      currentValue = (inputElement as HTMLTextAreaElement)?.value;
    }
    // Check for radio buttons
    else if (element.querySelector('input[type="radio"]')) {
      type = 'radio';
      inputElement = element as HTMLElement;
      const radios = element.querySelectorAll('input[type="radio"]');
      options = Array.from(radios).map(radio => {
        const labelText = radio.nextElementSibling?.textContent?.trim() ||
                         (radio as HTMLInputElement).value;
        return labelText;
      });
      const checked = element.querySelector('input[type="radio"]:checked') as HTMLInputElement;
      currentValue = checked?.nextElementSibling?.textContent?.trim();
    }
    // Check for checkbox
    else if (element.querySelector('input[type="checkbox"]')) {
      type = 'checkbox';
      inputElement = element as HTMLElement;
    }
    // Default to text input (or typeahead if ARIA combobox)
    else {
      const input = element.querySelector('input') as HTMLInputElement;
      if (input) {
        const ariaAutocomplete = input.getAttribute('aria-autocomplete');
        const isCombobox =
          input.getAttribute('role') === 'combobox' ||
          ariaAutocomplete === 'list' ||
          ariaAutocomplete === 'both' ||
          !!input.getAttribute('aria-controls');
        type = isCombobox ? 'typeahead' : 'text';
        inputElement = input;
        currentValue = input.value;
      }
    }

    if (inputElement) {
      return {
        id: `field_${index}`,
        label,
        type,
        required: isRequired,
        options,
        element: inputElement,
        currentValue,
      };
    }

    return null;
  }

  /**
   * Parse a standalone select element
   */
  private parseSelectElement(select: HTMLSelectElement, index: number): FormField | null {
    // Try to find associated label
    const labelFor = select.id ? document.querySelector(`label[for="${select.id}"]`) : null;
    const parentLabel = select.closest('label');
    const ariaLabel = select.getAttribute('aria-label');
    const label = labelFor?.textContent?.trim() || parentLabel?.textContent?.trim() || ariaLabel || `Select ${index + 1}`;

    const options = Array.from(select.options)
      .map(opt => opt.textContent?.trim() || '')
      .filter(text => text && text !== 'Select an option');

    return {
      id: `select_${index}`,
      label,
      type: 'select',
      required: select.required || select.getAttribute('aria-required') === 'true',
      options,
      element: select,
      currentValue: select.value,
    };
  }

  /**
   * Parse a standalone input element
   */
  private parseInputElement(input: HTMLInputElement, index: number): FormField | null {
    // Skip hidden or submit inputs
    if (input.type === 'hidden' || input.type === 'submit') return null;

    const { label, labelFromPlaceholder } = resolveFieldLabel(input, `Input ${index + 1}`);

    const ariaAutocomplete = input.getAttribute('aria-autocomplete');
    const isCombobox =
      input.getAttribute('role') === 'combobox' ||
      ariaAutocomplete === 'list' ||
      ariaAutocomplete === 'both' ||
      !!input.getAttribute('aria-controls');

    return {
      id: `input_${index}`,
      label,
      labelFromPlaceholder,
      type: isCombobox ? 'typeahead' : 'text',
      required: input.required || input.getAttribute('aria-required') === 'true',
      element: input,
      currentValue: input.value,
    };
  }

  /**
   * Parse a standalone textarea element
   */
  private parseTextareaElement(textarea: HTMLTextAreaElement, index: number): FormField | null {
    // Try to find associated label
    const labelFor = textarea.id ? document.querySelector(`label[for="${textarea.id}"]`) : null;
    const parentLabel = textarea.closest('label');
    const ariaLabel = textarea.getAttribute('aria-label');
    const placeholder = textarea.placeholder;
    const label = labelFor?.textContent?.trim() || parentLabel?.textContent?.trim() || ariaLabel || placeholder || `Text ${index + 1}`;

    return {
      id: `textarea_${index}`,
      label,
      type: 'textarea',
      required: textarea.required || textarea.getAttribute('aria-required') === 'true',
      element: textarea,
      currentValue: textarea.value,
    };
  }

  /**
   * Parse a radio button group
   */
  private parseRadioGroup(container: Element, name: string, index: number): FormField | null {
    const radios = container.querySelectorAll(`input[type="radio"][name="${name}"]`);
    if (radios.length === 0) return null;

    // Try to find the group label
    const firstRadio = radios[0] as HTMLInputElement;
    const fieldset = firstRadio.closest('fieldset');
    const legend = fieldset?.querySelector('legend');
    const groupContainer = firstRadio.closest('[role="radiogroup"]');
    const ariaLabel = groupContainer?.getAttribute('aria-label');

    const label = legend?.textContent?.trim() || ariaLabel || `Choice ${index + 1}`;

    const options = Array.from(radios).map(radioLabelText);

    // Smallest ancestor holding every radio of this group, so filling stays inside it
    let group: HTMLElement = firstRadio.parentElement!;
    while (group !== container && !Array.from(radios).every(r => group.contains(r))) {
      group = group.parentElement!;
    }

    const checked = container.querySelector(`input[type="radio"][name="${name}"]:checked`) as HTMLInputElement;

    return {
      id: `radio_${index}`,
      label,
      type: 'radio',
      required: firstRadio.required || firstRadio.getAttribute('aria-required') === 'true',
      options,
      element: group,
      currentValue: checked ? radioLabelText(checked) : undefined,
    };
  }

  private async getProfileCity(): Promise<string | null> {
    try {
      const response = await chrome.runtime.sendMessage({
        action: 'profile_get',
        visitorId: this.visitorId,
      });
      const city = response?.profile?.city?.trim();
      return city && isValidTypeaheadAnswer(city) ? city : null;
    } catch {
      return null;
    }
  }

  /**
   * Get answer for a form field from backend
   */
  private async getAnswerForField(field: FormField): Promise<string | null> {
    try {
      const genericLabel = isGenericFieldLabel(field.label);
      const placeholderOnlyTypeahead = field.type === 'typeahead' && !!field.labelFromPlaceholder;

      if (genericLabel || placeholderOnlyTypeahead) {
        if (field.type === 'typeahead') {
          const city = await this.getProfileCity();
          if (city) {
            console.log(`📍 Using profile city for typeahead "${field.label}": ${city}`);
            return city;
          }
        }
        console.log(`Skipping backend lookup for generic/placeholder field: "${field.label}"`);
        return null;
      }

      if (field.type === 'typeahead' && isLocationFieldLabel(field.label)) {
        const city = await this.getProfileCity();
        if (city) {
          console.log(`📍 Using profile city for "${field.label}": ${city}`);
          return city;
        }
      }

      const response = await chrome.runtime.sendMessage({
        action: 'easyApply_lookupAnswer',
        visitorId: this.visitorId,
        questionText: field.label,
        questionType: field.type,
        options: field.options,
      });

      if (response?.success) {
        if (response.found) {
          const stored = response.answer as string;
          if (field.type === 'typeahead' && !isValidTypeaheadAnswer(stored)) {
            return null;
          }
          return stored;
        }
        if (response.suggestedAnswer && response.confidence >= 0.7) {
          const suggested = response.suggestedAnswer as string;
          if (field.type === 'typeahead' && !isValidTypeaheadAnswer(suggested)) {
            console.log(`Rejecting long AI typeahead answer for "${field.label}"`);
            return null;
          }
          // Auto-use high confidence AI answers
          await chrome.runtime.sendMessage({
            action: 'easyApply_saveAnswer',
            visitorId: this.visitorId,
            questionText: field.label,
            questionType: field.type,
            answer: suggested,
            answerSource: 'ai',
          });
          return suggested;
        }
      }
      return null;
    } catch (error) {
      console.error('Error getting answer:', error);
      return null;
    }
  }

  /**
   * Fill a form field with a value
   */
  private async fillField(field: FormField, value: string): Promise<boolean> {
    const element = field.element;

    switch (field.type) {
      case 'select': {
        const select = element as HTMLSelectElement;
        // Find matching option
        const option = Array.from(select.options).find(
          opt => opt.value === value ||
                 opt.textContent?.trim().toLowerCase() === value.toLowerCase() ||
                 opt.textContent?.includes(value)
        );
        if (option) {
          console.log(`📝 Filling select: target="${option.value}" (text="${option.textContent?.trim()}")`);

          // Strategy 1: Native setter + events (bypasses React controlled component)
          const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
          if (nativeSetter) {
            nativeSetter.call(select, option.value);
          } else {
            select.value = option.value;
          }
          select.dispatchEvent(new Event('input', { bubbles: true }));
          select.dispatchEvent(new Event('change', { bubbles: true }));

          // Strategy 2: Set selectedIndex directly
          if (select.value !== option.value) {
            console.log('📝 Strategy 1 failed, trying selectedIndex');
            select.selectedIndex = option.index;
            select.dispatchEvent(new Event('change', { bubbles: true }));
          }

          // Strategy 3: Simulate full user interaction (focus, mousedown, click)
          // Some LinkedIn components only respond to the full event sequence
          if (select.value !== option.value) {
            console.log('📝 Strategy 2 failed, trying full event simulation');
            select.focus();
            select.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            await sleep(100);
            option.selected = true;
            select.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            select.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            select.dispatchEvent(new Event('input', { bubbles: true }));
            select.dispatchEvent(new Event('change', { bubbles: true }));
            select.blur();
          }

          console.log(`📝 Select final value: "${select.value}" (wanted: "${option.value}", match: ${select.value === option.value})`);
        } else {
          console.log(`⚠️ Select option not found for value "${value}". Available:`, Array.from(select.options).map(o => o.textContent?.trim()));
        }
        break;
      }

      case 'typeahead': {
        const input = element as HTMLInputElement;
        console.log(`📝 Typeahead: searching for "${value}"`);

        input.focus();
        const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (nativeSetter) {
          nativeSetter.call(input, value);
        } else {
          input.value = value;
        }
        input.dispatchEvent(new Event('input', { bubbles: true }));

        const ariaControlsId = input.getAttribute('aria-controls');
        const findOptions = (): HTMLElement[] => {
          if (ariaControlsId) {
            const listbox = document.getElementById(ariaControlsId);
            if (listbox) {
              const opts = Array.from(listbox.querySelectorAll('[role="option"], li')) as HTMLElement[];
              if (opts.length > 0) return opts;
            }
          }
          for (const lb of Array.from(document.querySelectorAll('[role="listbox"]'))) {
            if ((lb as HTMLElement).offsetParent === null) continue;
            const opts = Array.from(lb.querySelectorAll('[role="option"], li')) as HTMLElement[];
            if (opts.length > 0) return opts;
          }
          const classFallback = Array.from(document.querySelectorAll(
            '.basic-typeahead__triggered-content [role="option"], .basic-typeahead__triggered-content li, .artdeco-typeahead__result-list li'
          )) as HTMLElement[];
          return classFallback;
        };

        let options: HTMLElement[] = [];
        const start = Date.now();
        while (Date.now() - start < 2000) {
          options = findOptions();
          if (options.length > 0) break;
          await sleep(100);
        }

        if (options.length === 0) {
          console.warn(`⚠️ Typeahead: no listbox appeared for "${value}", bailing to needsInput`);
          input.blur();
          return false;
        }

        const valueLower = value.toLowerCase();
        const exact = options.find(opt => opt.textContent?.trim().toLowerCase() === valueLower);
        const contains = options.find(opt => {
          const text = opt.textContent?.trim().toLowerCase() || '';
          return text.includes(valueLower) || valueLower.includes(text);
        });
        const chosen = exact || contains;

        if (!chosen) {
          console.warn(`⚠️ Typeahead: no matching option found for "${value}", bailing to needsInput. Options:`,
            options.map(o => o.textContent?.trim()));
          input.blur();
          return false;
        }

        const chosenText = chosen.textContent?.trim() || '';
        console.log(`📝 Typeahead: clicked option "${chosenText}"`);
        chosen.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        chosen.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        chosen.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await sleep(150);

        const inputValueLower = input.value.toLowerCase();
        const chosenLower = chosenText.toLowerCase();
        if (!inputValueLower.includes(chosenLower) && !chosenLower.includes(inputValueLower)) {
          console.log(`📝 Typeahead: click did not commit, falling back to ArrowDown+Enter`);
          input.focus();
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
          await sleep(100);
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          await sleep(150);
        }
        input.blur();
        break;
      }

      case 'text':
      case 'textarea': {
        const input = element as HTMLInputElement | HTMLTextAreaElement;
        input.focus();
        // Use native setter to bypass React's controlled component interception
        const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (nativeSetter) {
          nativeSetter.call(input, value);
        } else {
          input.value = value;
        }
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.blur();
        break;
      }

      case 'radio': {
        const radios = element.querySelectorAll('input[type="radio"]');
        for (const radio of radios) {
          const radioInput = radio as HTMLInputElement;
          const labelText = radioLabelText(radioInput);
          if (labelText.toLowerCase() === value.toLowerCase() ||
              labelText.includes(value) ||
              value.includes(labelText)) {
            radioInput.click(); // React ignores a direct `checked` assignment
            break;
          }
        }
        break;
      }

      case 'checkbox': {
        const checkboxes = element.querySelectorAll('input[type="checkbox"]');
        const values = value.split(',').map(v => v.trim().toLowerCase());
        for (const checkbox of checkboxes) {
          const checkboxInput = checkbox as HTMLInputElement;
          const labelText = checkboxInput.nextElementSibling?.textContent?.trim().toLowerCase() ||
                           checkboxInput.value.toLowerCase();
          checkboxInput.checked = values.some(v => labelText.includes(v) || v.includes(labelText));
          checkboxInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
        break;
      }
    }

    await sleep(100);
    return true;
  }

  /**
   * Handle resume selection step
   */
  private async handleResumeStep(): Promise<void> {
    // Check if a resume is already selected
    const selectedResume = document.querySelector(SELECTORS.resumeCardSelected);
    if (selectedResume) {
      console.log('Resume already selected');
      return;
    }

    // Select the first available resume
    const resumeCards = document.querySelectorAll(SELECTORS.resumeCard);
    if (resumeCards.length > 0) {
      const firstCard = resumeCards[0] as HTMLElement;
      const radioLabel = firstCard.querySelector(SELECTORS.resumeToggleLabel) as HTMLElement;
      if (radioLabel) {
        radioLabel.click();
        await sleep(500);
        console.log('Selected first resume');
      }
    }
  }

  /**
   * Close the modal
   */
  async closeModal(): Promise<void> {
    const dismissBtn = document.querySelector(SELECTORS.dismissButton) as HTMLElement;
    if (dismissBtn) {
      dismissBtn.click();
      await sleep(500);
    }
  }
}

/**
 * Export singleton instance creator
 */
export function createEasyApplyController(visitorId: string): EasyApplyController {
  return new EasyApplyController(visitorId);
}
