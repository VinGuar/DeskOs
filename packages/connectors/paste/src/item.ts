import { createHash } from "node:crypto";
import { type MailMessage, readContent, readMail, sourceId } from "@deskos/connector-mail";
import { cutText, type RawItem, shortLine, tidyText } from "@deskos/core";
import { z } from "zod";

const MAX_TEXT = 20_000;

export type PasteKind = "email" | "chat";
export const ITEM_KINDS = { email: "email.message", chat: "chat.message" } as const;

/** What the owner hands over. Only the text is needed. */
export const pasteInputSchema = z
  .object({
    text: z.string(),
    /** Who wrote it: an address for email, any name for chat. */
    from: z.string().max(1000).optional(),
    /** When it was sent. */
    at: z.iso.datetime({ offset: true }).optional(),
    /** Email only. */
    subject: z.string().max(1000).optional(),
    /** Chat only: the channel, group, or person it was in. */
    channel: z.string().max(1000).optional(),
  })
  .strict();
export type PasteInput = z.output<typeof pasteInputSchema>;

/** Something is wrong with what was pasted. The message is for the owner and quotes nothing. */
export class PasteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasteError";
  }
}

/** What a pasted `chat.message` item holds. It can be a whole conversation: nothing is split. All of it is untrusted. */
export interface ChatMessage {
  readonly id: string;
  readonly from?: { readonly name: string };
  readonly channel?: string;
  readonly text: string;
  /** `text` is only the beginning. */
  readonly text_cut?: true;
  readonly manual_source: true;
}

export interface PastedItem extends RawItem {
  readonly data: ChatMessage | MailMessage;
}

/** The same paste gives the same item, with the same id. */
export function readPaste(kind: PasteKind, input: PasteInput): PastedItem {
  const text = tidyText(input.text);
  if (text === "") throw new PasteError("there is no text in it");
  if (kind === "chat") return readChat(text, input);
  if (isGiven(input.channel)) throw new PasteError("an email has no channel");
  return readSource(input) ?? readWritten(text, input);
}

/** An email with its headers. Null when it has none, or when the owner said what they are. */
function readSource(input: PasteInput): PastedItem | null {
  if ([input.from, input.subject, input.at].some(isGiven)) return null;
  const item = readMail(Buffer.from(input.text), { keepDiscarded: true });
  // "Date: Friday" can be the first line of any text. An address after "From:" hardly is.
  return item === null || item === "discarded" || !item.data.from ? null : item;
}

function readWritten(text: string, input: PasteInput): PastedItem {
  const headers = new Map([
    ["from", input.from],
    ["subject", input.subject],
  ]);
  const content = readContent({
    header: (name) => headers.get(name),
    body: {
      type: "text/plain",
      name: "",
      attached: false,
      parts: [],
      size: () => undefined,
      text: () => text,
    },
  });
  if (isGiven(input.from) && !content.from) {
    throw new PasteError("from must be an email address, like Sam <sam@example.com>");
  }
  const { id, ...item } = identify("email", input.at, content);
  return { ...item, data: { id, labels: [], manual_source: true, ...content } };
}

function readChat(text: string, input: PasteInput): PastedItem {
  if (isGiven(input.subject)) throw new PasteError("a chat message has no subject");
  const name = shortLine(input.from ?? "");
  const channel = shortLine(input.channel ?? "");
  const content = {
    ...(name === "" ? {} : { from: { name } }),
    ...(channel === "" ? {} : { channel }),
    text: cutText(text, MAX_TEXT),
    ...(text.length > MAX_TEXT ? { text_cut: true as const } : {}),
  };
  const { id, ...item } = identify("chat", input.at, content);
  return { ...item, data: { id, manual_source: true, ...content } };
}

const isGiven = (value: string | undefined): boolean => (value ?? "").trim() !== "";

function identify(kind: PasteKind, at: string | undefined, content: object) {
  const date = at === undefined ? null : new Date(at).toISOString();
  const id = createHash("sha256")
    .update(JSON.stringify([date, content]))
    .digest("base64url");
  return {
    id,
    source_id: sourceId(id),
    kind: ITEM_KINDS[kind],
    ...(date === null ? {} : { occurred_at: date }),
  };
}
