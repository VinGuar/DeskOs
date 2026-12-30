import type { RawItem, TriageNote, TriageSignal } from "../connectors/connector.ts";
import { personName, record, text } from "../connectors/describe.ts";
import { shortLine } from "../util/text.ts";
import { findDue } from "./deadline.ts";
import { findLinks } from "./links.ts";
import { findQuestion } from "./question.ts";

/**
 * Triage notes for the item shapes more than one connector shares (F4): chat
 * messages (`ChatMessageData`) and calendar events (Google's event shape).
 * Data comes from outside and is read field by field, as in `describe.ts`.
 */

const THREAD_MAX = 512;
const NAME_MAX = 200;

/** A sender as a note holds it, or undefined when nothing names them. */
export function triageSender(name: unknown, id: unknown): TriageNote["sender"] {
  const known = shortLine(text(id) ?? "").slice(0, NAME_MAX);
  const shown = shortLine(text(name) ?? "").slice(0, NAME_MAX) || known;
  return shown === "" ? undefined : { name: shown, ...(known === "" ? {} : { id: known }) };
}

/** The first that can be a thread's key. */
export function threadKey(...keys: unknown[]): string | undefined {
  return keys.map(text).find((k) => k !== undefined && k.length <= THREAD_MAX);
}

/**
 * A chat message from any connector. `conversation` is what it belongs to when
 * that is wider than its thread: a direct conversation is one matter, not one
 * per message.
 */
export function triageChatMessage(
  item: RawItem,
  opts: { conversation?: string } = {},
): TriageNote | null {
  const data = record(item.data);
  const thread = threadKey(opts.conversation, data?.thread_id, data?.id);
  if (!data || thread === undefined) return null;
  if (data.from_me === true) return { thread, from_me: true, signals: [] };
  const from = record(data.from);
  const sender = triageSender(from?.name, from?.id);
  const said = text(data.text) ?? "";
  const ask = findQuestion(said);
  const due = findDue(said, ask);
  const links = findLinks(said, { cut: data.text_cut === true });
  const signals: TriageSignal[] = [];
  if (data.direct === true) signals.push("direct");
  if (data.mentions_me === true) signals.push("names_me");
  if (ask !== undefined) signals.push("question");
  if (data.manual_source === true) signals.push("handed_over");
  return {
    thread,
    signals,
    ...(sender === undefined ? {} : { sender }),
    ...(ask === undefined ? {} : { ask }),
    ...(due === undefined ? {} : { due }),
    ...(links.length === 0 ? {} : { links }),
  };
}

/**
 * A calendar event asks something only while the owner has not answered the
 * invitation. The answer is due when it starts. Every date of a series is the
 * same matter.
 */
export function triageCalendarEvent(item: RawItem): TriageNote | null {
  const data = record(item.data);
  const thread = threadKey(data?.recurringEventId, data?.id);
  if (!data || thread === undefined || data.status === "cancelled") return null;
  const me = Array.isArray(data.attendees)
    ? data.attendees.map(record).find((a) => a?.self === true)
    : undefined;
  if (me?.responseStatus !== "needsAction") return null;
  const organizer = record(data.organizer);
  const sender = triageSender(personName(data.organizer), organizer?.email);
  const start = record(data.start);
  const deadline = text(start?.date) ?? text(start?.dateTime);
  return {
    thread,
    signals: ["invitation"],
    ...(sender === undefined ? {} : { sender }),
    ...(deadline !== undefined && isWhen(deadline) ? { deadline } : {}),
  };
}

/** A date, or a moment with its offset. */
function isWhen(v: string): boolean {
  return (
    /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(v) &&
    !Number.isNaN(Date.parse(v))
  );
}
