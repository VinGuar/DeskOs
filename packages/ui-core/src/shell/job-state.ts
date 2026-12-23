import type { JobAction, JobView } from "../api/client.ts";
import { formatUsd } from "./format.ts";

/** Job states in words, and what the owner can do in each. Mirrors the daemon's state table. */

const STATE_LABELS: Record<string, string> = {
  queued: "Queued",
  starting: "Starting",
  running: "Running",
  needs_input: "Waiting for you",
  review: "Ready for review",
  approved: "Approved",
  rejected: "Rejected",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

export function stateLabel(state: string): string {
  return STATE_LABELS[state] ?? state;
}

export type Tone = "neutral" | "info" | "active" | "attention" | "ok" | "danger";

/** The color a state's dot gets: blue while working, amber when it waits on the owner. */
export function stateTone(state: string): Tone {
  switch (state) {
    case "running":
      return "active";
    case "queued":
    case "starting":
      return "info";
    case "review":
    case "needs_input":
    case "interrupted":
      return "attention";
    case "approved":
      return "ok";
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

/** True while an agent may be working in the sandbox, so its changes cannot be read yet. */
export function isActive(state: string): boolean {
  return state === "queued" || state === "starting" || state === "running";
}

/** Waiting on the owner: these come first in lists. */
export function needsOwner(state: string): boolean {
  return state === "review" || state === "needs_input" || state === "interrupted";
}

/** What the owner can do to a job in each state. Mirrors the daemon's state table. */
export function jobActions(state: string): readonly (JobAction | "request-changes")[] {
  switch (state) {
    case "queued":
    case "starting":
    case "running":
    case "needs_input":
      return ["cancel"];
    case "review":
      return ["request-changes", "reject"];
    case "interrupted":
      return ["resume", "discard"];
    default:
      return [];
  }
}

/**
 * `reply`: in review, a message sends the agent back. `working`: the agent is
 * at work; a message waits for it. `closed`: neither.
 */
export function replyMode(state: string): "reply" | "working" | "closed" {
  if (state === "review") return "reply";
  return isActive(state) || state === "needs_input" ? "working" : "closed";
}

export interface FollowUpText {
  text: string;
  /** Still in Approvals, for the owner to decide. */
  waiting: boolean;
  /** Where the result can be seen: https only. */
  url: string | null;
}

/** Where the request made after a delivery stands. Null: there is none. */
export function followUpText(followUp: JobView["follow_up"]): FollowUpText | null {
  // Without a request, the job's error says why.
  if (!followUp || followUp.request === null) return null;
  const { title = "A second request", result } = followUp;
  const say = (text: string) => ({ text, waiting: false, url: null });
  const why = result?.reason ? `: ${result.reason}` : ".";
  switch (result?.kind) {
    case undefined:
      return { text: `Waiting for your decision in Approvals: ${title}`, waiting: true, url: null };
    case "sent":
      return {
        ...say(`Done: ${title}`),
        url: result?.url?.startsWith("https://") ? result.url : null,
      };
    case "rejected":
      return say(`You rejected this: ${title}`);
    case "expired":
      return say(`Expired before you decided: ${title}`);
    case "failed":
      return say(`${title}: this did not go through, nothing was sent${why}`);
    default:
      return say(
        `${title}: this may or may not have gone through. Check before you try again${why}`,
      );
  }
}

const LIMIT_LABELS: Record<string, string> = {
  max_cost_usd: "cost limit",
  max_wall_ms: "time limit",
  max_tokens: "token limit",
  max_files_changed: "file change limit",
  max_turns: "turn limit",
};

function formatLimitValue(limit: string, value: number | null): string {
  if (value === null) return "unknown";
  if (limit === "max_cost_usd") return formatUsd(value);
  if (limit === "max_wall_ms") return `${Math.round(value / 1000)} s`;
  return String(value);
}

/** "Paused at its cost limit: used $2.00, limit $2.00." */
export function limitText(hit: {
  limit: string;
  used: number | null;
  allowed: number | null;
}): string {
  return `Paused at its ${LIMIT_LABELS[hit.limit] ?? "limit"}: used ${formatLimitValue(hit.limit, hit.used)}, limit ${formatLimitValue(hit.limit, hit.allowed)}.`;
}

/** How an agent run ended, in words. */
export function outcomeText(outcome: string): string {
  switch (outcome) {
    case "success":
      return "Finished";
    case "error":
      return "Ended with an error";
    case "max_turns":
      return "Stopped at the turn limit";
    case "max_budget":
      return "Stopped at the cost limit";
    case "crashed":
      return "The agent crashed";
    case "timed_out":
      return "Ran out of time";
    case "cancelled":
      return "Stopped";
    default:
      return outcome ? `Ended: ${outcome}` : "Ended";
  }
}

function clip(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** One line for a test result. */
export function testOutcomeText(outcome: string, exitCode: number | null, error = ""): string {
  switch (outcome) {
    case "passed":
      return "Tests passed";
    case "failed":
      return `Tests failed${exitCode === null ? "" : ` (exit code ${exitCode})`}`;
    case "timed_out":
      return "Tests ran out of time and were stopped";
    case "error":
      return clip(`Tests could not start${error ? `: ${error}` : ""}`);
    default:
      return `Tests: ${outcome}`;
  }
}

/**
 * Splits a command typed in one line into program and arguments, the way a
 * person reads it: spaces separate, double quotes group. No shell runs it;
 * nothing else is special. Null when a quote is left open.
 */
export function parseCommandLine(text: string): string[] | null {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (const ch of text) {
    if (ch === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && /\s/.test(ch)) {
      if (started) out.push(current);
      current = "";
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (quoted) return null;
  if (started) out.push(current);
  return out;
}

/** A command for display, quoting arguments that need it. */
export function formatCommand(argv: readonly string[]): string {
  return argv.map((a) => (a === "" || /[\s"]/.test(a) ? `"${a}"` : a)).join(" ");
}
