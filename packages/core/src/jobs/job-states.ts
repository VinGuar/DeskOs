import type { JobState } from "../entities/jobs.ts";

/** Allowed job state changes (F1). Design: DECISIONS.md "Job state machine, limits, and recovery (M2-T03)". */
export const JOB_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = Object.freeze({
  queued: ["starting", "cancelled"],
  starting: ["running", "needs_input", "failed", "cancelled", "interrupted"],
  running: ["needs_input", "review", "failed", "cancelled", "interrupted"],
  needs_input: ["queued", "review", "cancelled"],
  review: ["approved", "rejected", "queued", "cancelled"],
  interrupted: ["queued", "cancelled"],
  approved: [],
  rejected: [],
  failed: [],
  cancelled: [],
});

export const FINAL_JOB_STATES: readonly JobState[] = Object.freeze(
  (Object.keys(JOB_TRANSITIONS) as JobState[]).filter((s) => JOB_TRANSITIONS[s].length === 0),
);

export class IllegalTransitionError extends Error {
  readonly from: JobState;
  readonly to: JobState;
  constructor(from: JobState, to: JobState) {
    super(`a job cannot go from ${from} to ${to}`);
    this.name = "IllegalTransitionError";
    this.from = from;
    this.to = to;
  }
}

export function canTransition(from: JobState, to: JobState): boolean {
  return JOB_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: JobState, to: JobState): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}
