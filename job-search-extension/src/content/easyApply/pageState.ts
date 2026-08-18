import {
  PAGE_STATE,
  applyOutcomeFromPageState,
  isAppliedLabel,
  isClosedListingText,
  isEasyApplyLabel,
  type PageState,
} from '../../constants/apply';

const DETAIL_ROOT_SELECTORS = [
  '.scaffold-layout__detail',
  '.jobs-search__job-details',
  '.job-view-layout',
  '.jobs-details',
  '.job-details-jobs-unified-top-card__container--two-pane',
];

function detailRoot(): Element {
  for (const sel of DETAIL_ROOT_SELECTORS) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return document.body;
}

const APPLY_CONTROL_SELECTORS = [
  '[aria-label="Easy Apply to this job"]',
  '[aria-label*="Easy Apply"]',
  '[aria-label*="Candidature simplifiée"]',
  '[data-view-name="job-apply-button"]',
  'button.jobs-apply-button',
  '.jobs-apply-button--top-card button',
  'a[href*="/apply/"]',
].join(', ');

function isDisplayed(el: Element): boolean {
  const html = el as HTMLElement;
  if (html.getAttribute('aria-hidden') === 'true') return false;
  if (html.hasAttribute('disabled') || html.getAttribute('aria-disabled') === 'true') return false;
  const style = window.getComputedStyle(html);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const rect = html.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function controlLabel(el: Element): string {
  return `${el.textContent || ''} ${el.getAttribute('aria-label') || ''}`;
}

function isAlreadyApplied(): boolean {
  const root = detailRoot();
  const inJobPane = root !== document.body;

  for (const el of root.querySelectorAll(
    `${APPLY_CONTROL_SELECTORS}, .artdeco-inline-feedback--success, [class*="applied-badge"], [componentkey*="applicationStatusInnerSlot"]`,
  )) {
    if (isAppliedLabel(controlLabel(el))) return true;
  }

  // Only scan labels inside the job detail pane — the jobs list also has "Applied" badges.
  if (!inJobPane) return false;
  for (const el of root.querySelectorAll('button, a, span, li, p')) {
    if (isAppliedLabel(el.textContent || '') || isAppliedLabel(el.getAttribute('aria-label') || '')) {
      return true;
    }
  }
  return false;
}

function isClosed(): boolean {
  return isClosedListingText(detailRoot().textContent || '');
}

function hasEasyApplyControl(): boolean {
  for (const el of detailRoot().querySelectorAll(APPLY_CONTROL_SELECTORS)) {
    if (!isDisplayed(el)) continue;
    if (isAppliedLabel(controlLabel(el))) continue;
    if (isEasyApplyLabel(controlLabel(el))) return true;
  }
  return false;
}

function hasExternalApply(): boolean {
  const root = detailRoot();
  for (const btn of root.querySelectorAll('button, a')) {
    if (!isDisplayed(btn)) continue;
    const label = controlLabel(btn).trim().toLowerCase();
    if (isEasyApplyLabel(label) || isAppliedLabel(label)) continue;
    if (label === 'apply' || label === 'apply now' || label.includes('apply on company')) return true;
  }
  return false;
}

function hasApplyForm(): boolean {
  return !!document.querySelector(
    '.jobs-easy-apply-content, .fb-dash-form-element, button[data-easy-apply-next-button], [data-test-modal-id="easy-apply-modal"], form input, form select',
  );
}

/** Classify the current LinkedIn job page. Terminal states are checked before apply controls. */
export function detectJobPageState(): PageState {
  if (isAlreadyApplied()) return PAGE_STATE.alreadyApplied;
  if (isClosed()) return PAGE_STATE.noLongerAccepting;

  if (window.location.href.includes('/apply')) {
    return hasApplyForm() ? PAGE_STATE.easyApply : PAGE_STATE.loading;
  }

  if (hasEasyApplyControl()) return PAGE_STATE.easyApply;
  if (hasExternalApply()) return PAGE_STATE.externalApply;
  return PAGE_STATE.loading;
}

export function applyResultFromPage(): { success: false; error: string } | null {
  const error = applyOutcomeFromPageState(detectJobPageState());
  return error ? { success: false, error } : null;
}
