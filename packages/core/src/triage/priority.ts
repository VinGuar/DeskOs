/**
 * What an item is to the owner, the most pressing first. `can_wait` asks
 * something that is not pressing or not clearly for the owner, `fyi` nothing.
 */
export const TRIAGE_PRIORITIES = [
  "blocking_someone",
  "needs_reply",
  "can_wait",
  "fyi",
  "noise",
] as const;
export type TriagePriority = (typeof TRIAGE_PRIORITIES)[number];

/** Below zero when `a` presses more than `b`. */
export const comparePriority = (a: TriagePriority, b: TriagePriority): number =>
  TRIAGE_PRIORITIES.indexOf(a) - TRIAGE_PRIORITIES.indexOf(b);
