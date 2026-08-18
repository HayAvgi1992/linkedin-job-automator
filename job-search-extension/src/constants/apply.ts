export const PAGE_STATE = {
  easyApply: 'easy_apply',
  alreadyApplied: 'already_applied',
  externalApply: 'external_apply',
  noLongerAccepting: 'no_longer_accepting',
  loading: 'loading',
} as const;

export type PageState = (typeof PAGE_STATE)[keyof typeof PAGE_STATE];

export const APPLY_OUTCOME = {
  alreadyApplied: 'already_applied',
  noLongerAccepting: 'no_longer_accepting',
  notEasyApply: 'not_easy_apply',
  navigationToApplyPage: 'NAVIGATION_TO_APPLY_PAGE',
} as const;

export const APPLY_REASON = {
  alreadyApplied: 'Already applied',
  noLongerAccepting: 'No longer accepting applications',
  notEasyApply: 'Not Easy Apply',
} as const;

export function isAppliedLabel(text: string): boolean {
  const t = text.trim().toLowerCase();
  return t === 'applied' || t === 'applied ✓' || t.startsWith('applied ') || t.includes('application submitted');
}

export function isEasyApplyLabel(text: string): boolean {
  const t = text.toLowerCase();
  return t.includes('easy apply') || t.includes('candidature simplifiée');
}

export function isClosedListingText(text: string): boolean {
  return text.toLowerCase().includes(APPLY_REASON.noLongerAccepting.toLowerCase());
}

export function applyOutcomeFromPageState(pageState: PageState): string | null {
  switch (pageState) {
    case PAGE_STATE.alreadyApplied:
      return APPLY_OUTCOME.alreadyApplied;
    case PAGE_STATE.noLongerAccepting:
      return APPLY_OUTCOME.noLongerAccepting;
    case PAGE_STATE.externalApply:
      return APPLY_OUTCOME.notEasyApply;
    default:
      return null;
  }
}

export function isInternalApplySignal(error?: string): boolean {
  return error === APPLY_OUTCOME.navigationToApplyPage;
}
