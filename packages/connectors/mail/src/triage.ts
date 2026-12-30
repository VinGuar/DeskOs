import {
  findDue,
  findLinks,
  findQuestion,
  type RawItem,
  type TriageNote,
  type TriageSignal,
  threadKey,
  triageSender,
} from "@deskos/core";

const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** Not something that waits on anybody. */
const DISCARDED = ["TRASH", "SPAM", "DRAFT", "CHAT"];

/**
 * What an `email.message` item (`MailMessage`) asks of the owner (F4). Null
 * for mail filed away: whoever takes a message out of the inbox is done with
 * it. Mail from a file or a paste has no inbox, so all of it counts.
 */
export function triageMail(item: RawItem): TriageNote | null {
  const data = record(item.data);
  if (!data) return null;
  const labels: unknown[] = Array.isArray(data.labels) ? data.labels : [];
  const handedOver = data.manual_source === true;
  const references = Array.isArray(data.references) ? data.references : [];
  const thread = threadKey(
    data.thread_id,
    references[0],
    data.in_reply_to,
    data.message_id,
    data.id,
  );
  if (thread === undefined || DISCARDED.some((l) => labels.includes(l))) return null;
  if (labels.includes("SENT")) return { thread, from_me: true, signals: [] };
  if (!handedOver && !labels.includes("INBOX")) return null;
  const from = record(data.from);
  const sender = triageSender(from?.name, from?.email);
  const written = [data.text, data.snippet].find((t) => typeof t === "string" && t.trim() !== "");
  const said = typeof written === "string" ? written : "";
  const subject = typeof data.subject === "string" ? data.subject : "";
  const ask = findQuestion(said) ?? findQuestion(subject);
  const due = findDue(said, ask) ?? findDue(subject);
  // Not from the snippet: it can end in the middle of an address.
  const links = said === data.text ? findLinks(said, { cut: data.text_cut === true }) : [];
  const none = (v: unknown) => !Array.isArray(v) || v.length === 0;
  const alone =
    Array.isArray(data.to) &&
    data.to.length === 1 &&
    none(data.cc) &&
    data.people_omitted !== true &&
    data.bulk !== true;
  const signals: TriageSignal[] = [];
  if (alone) signals.push("one_recipient");
  if (ask !== undefined) signals.push("question");
  if (data.bulk === true) signals.push("bulk");
  if (handedOver) signals.push("handed_over");
  return {
    thread,
    signals,
    ...(sender === undefined ? {} : { sender }),
    ...(ask === undefined ? {} : { ask }),
    ...(due === undefined ? {} : { due }),
    ...(links.length === 0 ? {} : { links }),
  };
}
