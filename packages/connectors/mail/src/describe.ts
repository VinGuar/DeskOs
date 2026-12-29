import {
  described,
  fieldLines,
  type ItemDescription,
  people,
  personName,
  purgedNote,
  type RawItem,
} from "@deskos/core";
import type { MailMessage } from "./message.ts";
import { REPLY, whyNotAnswered } from "./reply.ts";

const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

/** Labels worth a word; the owner's own labels are ids that say nothing. */
const LABELS: Record<string, string> = {
  INBOX: "inbox",
  SENT: "sent",
  UNREAD: "unread",
  IMPORTANT: "important",
  STARRED: "starred",
  DRAFT: "draft",
};

/** Read from outside: a field of the wrong shape means no reply is offered. */
function canAnswer(data: Record<string, unknown>): boolean {
  const person = (v: unknown) => typeof record(v)?.email === "string";
  const labels = data.labels;
  const replyTo = data.reply_to;
  if (!Array.isArray(labels) || !labels.every((l) => typeof l === "string")) return false;
  if (replyTo !== undefined && !(Array.isArray(replyTo) && replyTo.every(person))) return false;
  if (data.from !== undefined && !person(data.from)) return false;
  return (
    whyNotAnswered(data as unknown as Pick<MailMessage, "labels" | "reply_to" | "from">) === null
  );
}

/**
 * An `email.message` item (`MailMessage`) in words, for Ask (F13). With
 * `replies`, it says that a reply goes to the message's own id, as the
 * connector's `reply` drafts take it, unless it is one drafts refuse.
 */
export function describeMail(
  item: RawItem & { purged_at?: string },
  opts: { provider: string; replies?: boolean },
): ItemDescription | null {
  const data = record(item.data);
  const id = text(data?.id);
  if (!data || !id) return null;
  const ids = Array.isArray(data.labels) ? data.labels.filter((l) => typeof l === "string") : [];
  const labels = ids.map((l) => LABELS[l]).filter(Boolean);
  const answerable = opts.replies === true && canAnswer(data);
  const attachments = Array.isArray(data.attachments)
    ? data.attachments.map((a) => text(record(a)?.name)).filter(Boolean)
    : [];
  const lines = fieldLines([
    ["From", personName(data.from)],
    ["To", people(data.to, data.people_omitted === true)],
    ["Cc", people(data.cc)],
    ["When", item.occurred_at],
    ["Mailbox", opts.provider],
    ["Labels", labels.length > 0 ? labels.join(", ") : undefined],
    ["Bulk mail", data.bulk === true ? "yes" : undefined],
    ["Attached", attachments.length > 0 ? attachments.join(", ") : undefined],
    [
      "Note",
      data.manual_source === true
        ? "handed over by the owner; nothing vouches for its sender or date"
        : undefined,
    ],
  ]);
  const body = text(data.text) ?? text(data.snippet);
  const cut = data.text_cut === true ? "\n[only the beginning was kept]" : "";
  return described(
    "email",
    text(data.subject) ?? "(no subject)",
    lines,
    body ? `${body}${cut}` : purgedNote(item),
    answerable ? { reply: { type: REPLY, target: id } } : {},
  );
}
