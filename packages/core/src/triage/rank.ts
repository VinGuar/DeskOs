import type { TriageSignal } from "../connectors/connector.ts";
import { wallClock } from "../scheduler/triggers.ts";
import {
  FEEDBACK_WEIGHTS,
  type FeedbackCode,
  markedPriority,
  TriageFeedback,
  type TriageMark,
} from "./feedback.ts";
import type { TriageItem } from "./item.ts";
import { comparePriority, type TriagePriority } from "./priority.ts";

/**
 * All that ranking adds points for by itself; the owner's marks have
 * `FEEDBACK_WEIGHTS`. Within a priority the points decide, never across: no
 * number of points makes noise pressing.
 */
export const TRIAGE_WEIGHTS = {
  // What the connectors say.
  review_asked: 40,
  changes_asked: 30,
  unresolved: 20,
  question: 20,
  names_me: 20,
  direct: 20,
  invitation: 15,
  assigned: 15,
  one_recipient: 10,
  on_my_work: 10,
  handed_over: 0,
  bulk: 0,
  // When it is due.
  overdue: 25,
  due_today: 20,
  due_soon: 10,
  due_later: 2,
  // For each full day somebody waits, `MAX_WAITING_DAYS` at most.
  waiting: 2,
  // Nothing new for `OLD_DAYS`, and nothing says that it still holds.
  old: 0,
  // For each other place it came up in, `MAX_ALSO` at most.
  elsewhere: 5,
  nothing_asked: 0,
} as const satisfies Record<TriageSignal, number> & Record<string, number>;
/** `found`: a pack says so, with points of its own (`MAX_FOUND_POINTS`). */
export type TriageReasonCode = keyof typeof TRIAGE_WEIGHTS | FeedbackCode | "found";

export interface TriageReason {
  readonly code: TriageReasonCode;
  readonly points: number;
  /** The item of `also` it is about. Without it, it is about the item itself. */
  readonly item?: string;
  /** With `marked_signal`: which one. */
  readonly signal?: TriageSignal;
  /** With `found`: which pack's contribution, and what it says, to be shown as it is. */
  readonly provider?: string;
  readonly text?: string;
}

export interface RankedTriageItem extends TriageItem {
  readonly priority: TriagePriority;
  /** Where the rules have it, when the owner put it where it stands. */
  readonly by_rules?: TriagePriority;
  /** The sum of the points in `reasons`. Compares within one priority only. */
  readonly score: number;
  /** Why it stands where it does, at least one: the owner's own mark, then the weightiest. */
  readonly reasons: readonly TriageReason[];
}

const DAY_MS = 86_400_000;
const SOON_DAYS = 3;
/** A date that long ago no longer presses. */
const PASSED_DAYS = 14;
const MAX_WAITING_DAYS = 5;
const OLD_DAYS = 30;
const MAX_ALSO = 2;

/** Of the owner in particular, by the source's own fields, not by what a text says. */
const FOR_ME: readonly TriageSignal[] = [
  "direct",
  "names_me",
  "one_recipient",
  "on_my_work",
  "assigned",
  "handed_over",
];
/** Waits for the owner whatever else holds. */
const OPEN_ASK: readonly TriageSignal[] = ["invitation", "changes_asked", "unresolved"];
/** Perhaps a request, in words nothing here can read. */
const MAY_ASK: readonly TriageSignal[] = ["names_me", "assigned", "on_my_work"];
/** What a mailing does not have. A question and a date it can have. */
const NOT_A_MAILING: readonly TriageSignal[] = [
  "direct",
  "names_me",
  "review_asked",
  "assigned",
  "on_my_work",
  ...OPEN_ASK,
];

interface Rank {
  readonly priority: TriagePriority;
  readonly by_rules?: TriagePriority;
  readonly score: number;
  readonly reasons: readonly TriageReason[];
}

interface When {
  readonly now: number;
  /** The owner's day, as midnight UTC of its date. */
  readonly today: number;
}

/** What the owner's marks say about an item by itself. */
type Learned = (item: TriageItem) => readonly TriageReason[];

/**
 * Each item with its priority and the reasons for it, the most pressing first
 * (F4 AC1, AC2). Takes what `joinSources` gives. The same items at the same
 * time give the same order, whatever order they come in.
 *
 * It reads signals and dates, nothing that was written (AC6). A date in a text
 * is only its sender's claim: it can make a message a request, but only in a
 * direct conversation, with a question, does it make one pressing. What is joined under an item
 * lifts it to where that would stand by itself and a few points further, so a
 * link to an item gains its sender next to nothing.
 * What a pack found makes an item one that can wait, at least, and adds a few
 * points; it never makes one pressing.
 * `marks` are the owner's "wrong priority": one decides where its own item
 * stands, all of them together move others a few points (`TriageFeedback`).
 * `zone` is the owner's time zone (an IANA name): a whole day ends with theirs.
 * Design: DECISIONS.md "Ranking (M5-T04, part 1)" and "Feedback on the ranking
 * (M5-T04, part 2a)".
 */
export function rankTriage(
  items: Iterable<TriageItem>,
  {
    now,
    zone,
    marks = [],
  }: { readonly now: Date; readonly zone: string; readonly marks?: Iterable<TriageMark> },
): RankedTriageItem[] {
  const today = Math.floor(wallClock(now.getTime(), zone) / DAY_MS) * DAY_MS;
  const when = { now: now.getTime(), today };
  const feedback = new TriageFeedback(marks);
  return [...items].map((item) => ({ ...item, ...rankMarked(item, when, feedback) })).sort(byRank);
}

function rankMarked(item: TriageItem, when: When, feedback: TriageFeedback): Rank {
  const rank = rankMatter(item, when, (i) => feedback.reasonsFor(i));
  const mark = feedback.markOn(item.thread);
  const priority = mark && markedPriority(mark, item, rank.priority);
  if (priority === undefined) return rank;
  // Its own mark must not count twice.
  const { score, reasons } = rankMatter(item, when, (i) => feedback.reasonsFor(i, mark));
  return {
    priority,
    by_rules: rank.priority,
    score,
    reasons: [{ code: "marked", points: FEEDBACK_WEIGHTS.marked }, ...reasons],
  };
}

/** The item with what is joined under it. */
function rankMatter(item: TriageItem, when: When, learned: Learned): Rank {
  let best: Rank = rankOne(item, when, learned);
  const others = (item.also ?? []).map((i) => ({ id: i.id, ...rankOne(i, when, learned) }));
  for (const { id, priority, score, reasons } of others) {
    // On a tie the item's own reasons stay.
    if (
      comparePriority(priority, best.priority) < 0 ||
      (priority === best.priority && score > best.score)
    ) {
      best = { priority, score, reasons: reasons.map((r) => ({ ...r, item: id })) };
    }
  }
  // Mail a service sends about the same thing says nothing new.
  const places = Math.min(others.filter((i) => i.priority !== "noise").length, MAX_ALSO);
  if (places === 0) return best;
  const elsewhere = { code: "elsewhere", points: places * TRIAGE_WEIGHTS.elsewhere } as const;
  return {
    priority: best.priority,
    score: best.score + elsewhere.points,
    reasons: [...best.reasons, elsewhere].sort((a, b) => b.points - a.points),
  };
}

function rankOne(item: TriageItem, { now, today }: When, learned: Learned): Rank {
  const has = (signals: readonly TriageSignal[]) => signals.some((s) => item.signals.includes(s));
  const due = dueness(item.deadline, { now, today });
  const age =
    item.at === undefined ? 0 : Math.max(0, Math.floor((now - Date.parse(item.at)) / DAY_MS));
  const old =
    age >= OLD_DAYS && due === undefined && !has(["review_asked", "assigned", ...OPEN_ASK]);
  const asked = priorityOf(has, due, old);
  const found = item.found ?? [];
  const lifted = found.length > 0 && comparePriority("can_wait", asked) < 0;
  const priority = lifted ? "can_wait" : asked;

  const reasons: TriageReason[] = [...new Set(item.signals)].map((code) => ({
    code,
    points: TRIAGE_WEIGHTS[code],
  }));
  for (const { provider, text, points } of found) {
    reasons.push({ code: "found", points, provider, text });
  }
  if (due !== undefined) reasons.push({ code: due, points: TRIAGE_WEIGHTS[due] });
  // Nobody waits for an answer to what asks nothing.
  if (asked !== "fyi" && asked !== "noise") {
    if (old) reasons.push({ code: "old", points: TRIAGE_WEIGHTS.old });
    else if (age > 0) {
      const points = Math.min(age, MAX_WAITING_DAYS) * TRIAGE_WEIGHTS.waiting;
      reasons.push({ code: "waiting", points });
    }
  }
  if (priority === "fyi") {
    reasons.push({ code: "nothing_asked", points: TRIAGE_WEIGHTS.nothing_asked });
  }
  reasons.push(...learned(item));
  return {
    priority,
    score: reasons.reduce((sum, r) => sum + r.points, 0),
    // Whatever order a connector names its signals in.
    reasons: reasons.sort((a, b) => b.points - a.points || (keyOf(a) < keyOf(b) ? -1 : 1)),
  };
}

const keyOf = (r: TriageReason): string => `${r.code} ${r.signal ?? r.text ?? ""}`;

type Due = "overdue" | "due_today" | "due_soon" | "due_later";

function priorityOf(
  has: (signals: readonly TriageSignal[]) => boolean,
  due: Due | undefined,
  old: boolean,
): TriagePriority {
  if (has(["bulk"]) && !has(NOT_A_MAILING)) return "noise";
  if (has(["review_asked"])) return "blocking_someone";
  const pressing = due === "overdue" || due === "due_today";
  if (has(["direct"]) && has(["question"]) && pressing) return "blocking_someone";
  if (has(OPEN_ASK)) return "needs_reply";
  // "Please send it by Friday" asks too, without a question mark.
  const asks = has(["question"]) || due !== undefined;
  if (asks && has(FOR_ME) && !old) return "needs_reply";
  return asks || has(MAY_ASK) ? "can_wait" : "fyi";
}

function dueness(deadline: string | undefined, { now, today }: When): Due | undefined {
  if (deadline === undefined) return undefined;
  const wholeDay = deadline.length === 10;
  // Days from today for a day, from now for a moment.
  const days = (Date.parse(deadline) - (wholeDay ? today : now)) / DAY_MS;
  if (days < -PASSED_DAYS) return undefined;
  if (days < 0) return "overdue";
  if (wholeDay ? days === 0 : days <= 1) return "due_today";
  return days <= SOON_DAYS ? "due_soon" : "due_later";
}

/** Ties: the newest first, then by `thread`, which stays while a conversation goes on. */
function byRank(a: RankedTriageItem, b: RankedTriageItem): number {
  const time = (i: TriageItem) => (i.at === undefined ? 0 : Date.parse(i.at));
  return (
    comparePriority(a.priority, b.priority) ||
    b.score - a.score ||
    time(b) - time(a) ||
    (a.thread < b.thread ? -1 : a.thread > b.thread ? 1 : 0)
  );
}
