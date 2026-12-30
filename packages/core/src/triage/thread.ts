import { TRIAGE_SIGNALS, type TriageSignal } from "../connectors/connector.ts";
import type { TriageEvidence, TriageItem } from "./item.ts";
import { MAX_LINKS } from "./links.ts";

/** Most items one folded item names. The rest of a long thread is at the source. */
export const MAX_THREAD_EVIDENCE = 20;

/**
 * What holds for as long as the source says so. A word from the owner does not
 * end it: a review asked for is still asked for after "I'll look tomorrow".
 */
const STATES: ReadonlySet<TriageSignal> = new Set<TriageSignal>([
  "invitation",
  "review_asked",
  "assigned",
  "changes_asked",
  "unresolved",
]);

const DAY_MS = 86_400_000;

/**
 * One item per thread, made of what in it still waits on the owner. The
 * owner's own later message answers what came before it, except states. A
 * thread where nothing waits gives no item, and neither does an invitation to
 * something that has begun by `now`.
 *
 * `id`, title, sender, and ask are those of the item the thread is shown as:
 * the newest that asks something, else the newest with any signal, else the
 * newest. So `id` changes as a thread goes on; `thread` does not.
 * The order of the input does not matter. Design: DECISIONS.md "Folding a
 * thread (M5-T03, part 2a)".
 */
export function foldThreads(items: Iterable<TriageItem>, { now }: { now: Date }): TriageItem[] {
  const threads = new Map<string, TriageItem[]>();
  for (const item of items) {
    const thread = threads.get(item.thread);
    if (thread) thread.push(item);
    else threads.set(item.thread, [item]);
  }
  const folded: TriageItem[] = [];
  for (const thread of threads.values()) {
    const open = stillOpen(thread, now.getTime()).sort(newestFirst);
    if (open.length > 0) folded.push(fold(open));
  }
  return folded.sort(newestFirst);
}

function stillOpen(thread: readonly TriageItem[], now: number): TriageItem[] {
  const answered = Math.max(
    ...thread.map((i) => (i.from_me && i.at !== undefined ? Date.parse(i.at) : -Infinity)),
  );
  return thread.filter((item) => {
    if (item.from_me) return false;
    if (item.signals.includes("invitation") && begun(item.deadline, now)) return false;
    if (item.signals.some((s) => STATES.has(s))) return true;
    // Without a time nobody can say it was answered: rather one too many.
    return item.at === undefined || Date.parse(item.at) >= answered;
  });
}

/** `open`: newest first, at least one. */
function fold(open: readonly TriageItem[]): TriageItem {
  // The dates of a series all have one invitation: the next one comes first.
  const invited = open
    .filter((i) => i.signals.includes("invitation") && i.deadline !== undefined)
    .sort((a, b) => endOf(a.deadline) - endOf(b.deadline));
  const shown =
    open.find((i) => i.ask !== undefined) ??
    invited[0] ??
    open.find((i) => i.signals.length > 0) ??
    (open[0] as TriageItem);
  const series = shown === invited[0];
  const { deadline: _, due: __, at: ___, reply: ____, links: _____, ...rest } = shown;
  // "Look at this" and then "Can you today?" are often two messages.
  const links = [...new Set(open.flatMap((i) => i.links ?? []))].slice(0, MAX_LINKS);
  const page = shown.page ?? open.find((i) => i.page !== undefined)?.page;
  const at = series ? shown.at : open[0]?.at;
  const dated = series ? shown : firstDue(open);
  const reply = shown.reply ?? open.find((i) => i.reply !== undefined)?.reply;
  return {
    ...rest,
    ...(at === undefined ? {} : { at }),
    ...(dated?.deadline === undefined ? {} : { deadline: dated.deadline }),
    ...(dated?.due === undefined ? {} : { due: dated.due }),
    signals: signalsOf(open),
    ...(reply === undefined ? {} : { reply }),
    ...(page === undefined ? {} : { page }),
    ...(links.length === 0 ? {} : { links }),
    evidence: evidenceOf([shown, ...(series ? invited : []), ...open]),
  };
}

/**
 * Whoever names a date and later another means the later one. Of several
 * people's dates the earliest counts.
 */
function firstDue(open: readonly TriageItem[]): TriageItem | undefined {
  const latest = new Map<string, TriageItem>();
  for (const item of open) {
    if (item.deadline === undefined) continue;
    const who = item.sender?.id ?? item.sender?.name ?? "";
    if (!latest.has(who)) latest.set(who, item);
  }
  return [...latest.values()].sort((a, b) => endOf(a.deadline) - endOf(b.deadline))[0];
}

/** In a fixed order. One message by hand makes a mailing's thread a conversation. */
function signalsOf(open: readonly TriageItem[]): TriageSignal[] {
  return TRIAGE_SIGNALS.filter((s) =>
    s === "bulk"
      ? open.every((i) => i.signals.includes(s))
      : open.some((i) => i.signals.includes(s)),
  );
}

export function evidenceOf(items: readonly Pick<TriageItem, "evidence">[]): TriageEvidence[] {
  const byId = new Map<string, TriageEvidence>();
  for (const e of items.flatMap((i) => i.evidence)) if (!byId.has(e.id)) byId.set(e.id, e);
  return [...byId.values()].slice(0, MAX_THREAD_EVIDENCE);
}

/** A moment, or the end of a day. */
function endOf(deadline: string | undefined): number {
  if (deadline === undefined) return Infinity;
  return Date.parse(deadline) + (deadline.length === 10 ? DAY_MS : 0);
}

/** A whole day counts until it is over everywhere (UTC-12). */
function begun(deadline: string | undefined, now: number): boolean {
  if (deadline === undefined) return false;
  return endOf(deadline) + (deadline.length === 10 ? DAY_MS / 2 : 0) <= now;
}

/** Items without a time last. Ties by id, so that the same items give the same order. */
export function newestFirst(a: TriageItem, b: TriageItem): number {
  const [x, y] = [a, b].map((i) => (i.at === undefined ? -Infinity : Date.parse(i.at)));
  if (x !== y) return (y as number) - (x as number);
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
