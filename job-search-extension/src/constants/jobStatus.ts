import type { JobStatus } from '../types';

export const JOB_STATUS = {
  queued: 'queued',
  saved: 'saved',
  applying: 'applying',
  applied: 'applied',
  failed: 'failed',
  rejected: 'rejected',
  skipped: 'skipped',
  closed: 'closed',
} as const satisfies Record<string, JobStatus>;

/** Leave the queue and are never bulk-retried. `failed` is retryable and stays in queue. */
const TERMINAL_QUEUE_STATUSES: ReadonlySet<JobStatus> = new Set([
  JOB_STATUS.applied,
  JOB_STATUS.rejected,
  JOB_STATUS.skipped,
  JOB_STATUS.closed,
]);

export function isInQueue(status: JobStatus | undefined): boolean {
  return !status || !TERMINAL_QUEUE_STATUSES.has(status);
}

export function isBulkEligible(status: JobStatus | undefined, easyApply?: boolean): boolean {
  return !!easyApply && isInQueue(status);
}

/** Don't re-add these when a new search returns the same job. */
export function isSearchExcluded(status: JobStatus | undefined): boolean {
  return status === JOB_STATUS.rejected || status === JOB_STATUS.closed;
}
