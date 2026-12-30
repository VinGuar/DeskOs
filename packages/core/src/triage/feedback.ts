import { z } from "zod";
import { TRIAGE_SIGNALS, type TriageSignal } from "../connectors/connector.ts";
import type { TriageItem } from "./item.ts";
import { comparePriority, TRIAGE_PRIORITIES, type TriagePriority } from "./priority.ts";
import type { RankedTriageItem } from "./rank.ts";

/**
 * "Wrong priority" (F4): where the owner put an item, and what had put it
 * elsewhere. One per thread. It holds ids and codes, nothing that was written.
 * Design: DECISIONS.md "Feedback on the ranking (M5-T04, part 2a)".
 */
export const triageMarkSchema = z
  .object({
    /** `TriageItem.thread` and `id` as they were. */
    thread: z.string().min(1),
    item: z.string().min(1),
    /** Where the owner put it, and where the rules had. */
    priority: z.enum(TRIAGE_PRIORITIES),
    was: z.enum(TRIAGE_PRIORITIES),
    /** Whose message had put it there (`senderKey`), and the signals it had. */
    sender: z.string().min(1).optional(),
    signals: z.array(z.enum(TRIAGE_SIGNALS)),
    at: z.iso.datetime(),
  })
  .strict();
export type TriageMark = z.output<typeof triageMarkSchema>;

/**
 * Points for what the owner's marks on other threads say. Small on purpose:
 * they order items within a priority, never across, and a signal keeps at
 * least half of its own weight.
 */
export const FEEDBACK_WEIGHTS = {
  /** The owner put this very item here. Decides the priority, not the points. */
  marked: 0,
  /** For each mark on the same sender, `MAX_SENDER_MARKS` at most. */
  marked_sender: 4,
  /** For each mark on an item with the same signal, `MAX_SIGNAL_MARKS` at most. */
  marked_signal: 1,
} as const;
export type FeedbackCode = keyof typeof FEEDBACK_WEIGHTS;

const MAX_SENDER_MARKS = 3;
const MAX_SIGNAL_MARKS = 5;
/** Only the newest teach, so that the owner can change their mind. */
export const MAX_LEARNED_MARKS = 100;

/** They weigh nothing themselves: they say what an item is, not how much it presses. */
const NOT_LEARNED: readonly TriageSignal[] = ["bulk", "handed_over"];

/** The mark for putting `item` at `priority`, or null when the rules already have it there. */
export function markTriage(
  item: RankedTriageItem,
  priority: TriagePriority,
  now: Date,
): TriageMark | null {
  const was = item.by_rules ?? item.priority;
  if (priority === was) return null;
  // Something joined may be what put it there. Then that is what was wrong.
  const from = item.reasons.find((r) => r.item !== undefined)?.item;
  const cause = item.also?.find((i) => i.id === from) ?? item;
  const sender = senderKey(cause);
  return {
    thread: item.thread,
    item: item.id,
    priority,
    was,
    ...(sender === undefined ? {} : { sender }),
    signals: [...new Set(cause.signals)],
    at: now.toISOString(),
  };
}

/**
 * Where a marked item stands, or undefined when its mark no longer holds.
 * `rules` is where the rules put it now.
 *
 * It holds while what was marked still waits: an answer ends it. A new question
 * in the thread ends one that put it lower, and what presses more than it did
 * then is never kept down.
 */
export function markedPriority(
  mark: TriageMark,
  item: TriageItem,
  rules: TriagePriority,
): TriagePriority | undefined {
  if (item.id !== mark.item && !item.evidence.some((e) => e.id === mark.item)) return undefined;
  const lowered = comparePriority(mark.priority, mark.was) > 0;
  const asks = comparePriority(rules, "fyi") < 0;
  if (lowered && item.id !== mark.item && asks) return undefined;
  if (comparePriority(rules, mark.was) < 0 && comparePriority(rules, mark.priority) < 0) {
    return undefined;
  }
  return mark.priority;
}

export interface LearnedReason {
  readonly code: "marked_sender" | "marked_signal";
  readonly points: number;
  readonly signal?: TriageSignal;
}

/** The owner's marks, ready to be asked. The order they come in does not matter. */
export class TriageFeedback {
  readonly #byThread = new Map<string, TriageMark>();
  readonly #learned: ReadonlySet<TriageMark>;
  readonly #senders = new Map<string, number>();
  readonly #signals = new Map<TriageSignal, number>();

  constructor(marks: Iterable<TriageMark>) {
    // The newest first, and only the newest of a thread.
    for (const mark of [...marks].sort(newestFirst)) {
      if (!this.#byThread.has(mark.thread)) this.#byThread.set(mark.thread, mark);
    }
    this.#learned = new Set([...this.#byThread.values()].slice(0, MAX_LEARNED_MARKS));
    for (const mark of this.#learned) {
      const way = wayOf(mark);
      if (mark.sender !== undefined) add(this.#senders, mark.sender, way);
      for (const signal of new Set(mark.signals)) add(this.#signals, signal, way);
    }
  }

  markOn(thread: string): TriageMark | undefined {
    return this.#byThread.get(thread);
  }

  /** What the marks say about an item. `except` has already had its say. */
  reasonsFor(item: TriageItem, except?: TriageMark): LearnedReason[] {
    const own = except !== undefined && this.#learned.has(except) ? except : undefined;
    const reasons: LearnedReason[] = [];
    const sender = senderKey(item);
    if (sender !== undefined) {
      const sum = (this.#senders.get(sender) ?? 0) - (own?.sender === sender ? wayOf(own) : 0);
      const points = within(sum, MAX_SENDER_MARKS) * FEEDBACK_WEIGHTS.marked_sender;
      if (points !== 0) reasons.push({ code: "marked_sender", points });
    }
    for (const signal of new Set(item.signals)) {
      if (NOT_LEARNED.includes(signal)) continue;
      const sum =
        (this.#signals.get(signal) ?? 0) - (own?.signals.includes(signal) ? wayOf(own) : 0);
      const points = within(sum, MAX_SIGNAL_MARKS) * FEEDBACK_WEIGHTS.marked_signal;
      if (points !== 0) reasons.push({ code: "marked_signal", points, signal });
    }
    return reasons;
  }
}

/** Known again by the id at the source only. Anybody can take a name. */
function senderKey(item: TriageItem): string | undefined {
  const id = item.sender?.id;
  if (id === undefined) return undefined;
  return `${item.thread.slice(0, item.thread.indexOf("/"))}/${id.toLowerCase()}`;
}

/** 1 when the owner put it higher, -1 when lower. How far does not count. */
const wayOf = (mark: TriageMark): number => Math.sign(comparePriority(mark.was, mark.priority));

const within = (sum: number, max: number): number => Math.max(-max, Math.min(max, sum));

function add<K>(sums: Map<K, number>, key: K, n: number): void {
  sums.set(key, (sums.get(key) ?? 0) + n);
}

function newestFirst(a: TriageMark, b: TriageMark): number {
  const [x, y] = [JSON.stringify(a), JSON.stringify(b)];
  return Date.parse(b.at) - Date.parse(a.at) || (x < y ? -1 : x > y ? 1 : 0);
}
