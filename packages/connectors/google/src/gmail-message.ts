import type { RawItem } from "@deskos/core";
import { decodeEntities, htmlToText, line, tidy } from "./gmail-text.ts";
import type { GmailMessage, MessagePart } from "./schemas.ts";

const MAX_TEXT = 20_000;
/** HTML is mostly markup. Beyond this it is not looked at. */
const MAX_HTML = 2_000_000;
const MAX_LINE = 1000;
const MAX_PEOPLE = 100;
const MAX_ADDRESSES = 50_000;
const MAX_ATTACHMENTS = 100;
const MAX_REFERENCES = 50;

export interface MailPerson {
  readonly email: string;
  readonly name?: string;
}

/** What an `email.message` item holds. All of it is untrusted. */
export interface MailMessage {
  readonly id: string;
  readonly thread_id?: string;
  /** Gmail's label ids: `INBOX`, `UNREAD`, `SENT`, `CATEGORY_PROMOTIONS`, or `Label_...` for the owner's own. */
  readonly labels: readonly string[];
  readonly subject: string;
  readonly from?: MailPerson;
  readonly reply_to?: readonly MailPerson[];
  readonly to: readonly MailPerson[];
  readonly cc: readonly MailPerson[];
  /** More people than the lists hold. */
  readonly people_omitted?: true;
  /** The same at every mail service, unlike `id`. */
  readonly message_id?: string;
  readonly in_reply_to?: string;
  readonly references?: readonly string[];
  /** Sent to a list or in bulk: it says how to unsubscribe. */
  readonly bulk: boolean;
  readonly snippet: string;
  readonly text: string;
  /** `text` is only the beginning. */
  readonly text_cut?: true;
  /** Names and sizes only. The contents are never read. */
  readonly attachments: readonly { name: string; type: string; size?: number }[];
}

export const sourceId = (id: string): string => `message:${id}`;

/** A message that is gone, or in the trash or spam. */
export function goneItem(id: string): RawItem {
  return { source_id: sourceId(id), kind: "email.message", data: { id, status: "deleted" } };
}

export function toItem(message: GmailMessage): RawItem {
  const at = Number(message.internalDate ?? Number.NaN);
  const when = new Date(at);
  return {
    source_id: sourceId(message.id),
    kind: "email.message",
    // Core takes years of four digits only.
    ...(at > 0 && at < 253_402_300_800_000 ? { occurred_at: when.toISOString() } : {}),
    data: readMessage(message),
  };
}

export function readMessage(message: GmailMessage): MailMessage {
  const { payload } = message;
  const header = (name: string): string | undefined =>
    payload?.headers.find((h) => h.name.toLowerCase() === name)?.value;
  const people = (name: string) => readPeople(header(name) ?? "");
  const [from] = people("from").list;
  const to = people("to");
  const cc = people("cc");
  const replyTo = people("reply-to").list;
  const messageId = ids(header("message-id"))[0];
  const inReplyTo = ids(header("in-reply-to"))[0];
  const references = ids(header("references")).slice(-MAX_REFERENCES);
  const body = readBody(payload);
  return {
    id: message.id,
    ...(message.threadId === undefined ? {} : { thread_id: message.threadId }),
    labels: message.labelIds,
    subject: short(header("subject") ?? ""),
    ...(from ? { from } : {}),
    ...(replyTo.length > 0 ? { reply_to: replyTo } : {}),
    to: to.list,
    cc: cc.list,
    ...(to.more || cc.more ? { people_omitted: true as const } : {}),
    ...(messageId === undefined ? {} : { message_id: messageId }),
    ...(inReplyTo === undefined ? {} : { in_reply_to: inReplyTo }),
    ...(references.length > 0 ? { references } : {}),
    bulk: header("list-unsubscribe") !== undefined || header("list-id") !== undefined,
    // Gmail writes it as HTML text.
    snippet: short(decodeEntities(message.snippet)),
    ...body,
  };
}

const cut = (text: string, max: number): string =>
  text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "") : text;
/** Cut twice: a huge header is not worth cleaning in full. */
const short = (text: string): string => cut(line(cut(text, MAX_LINE * 4)), MAX_LINE);

/** The ids between angle brackets. */
function ids(value: string | undefined): string[] {
  return (cut(value ?? "", MAX_ADDRESSES).match(/<[^<>\s]{1,500}>/g) ?? []).map((id) =>
    id.slice(1, -1),
  );
}

type Body = Pick<MailMessage, "text" | "text_cut" | "attachments">;

/** The plain text a message comes with, else its HTML as text. */
function readBody(payload: MessagePart | undefined): Body {
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: { name: string; type: string; size?: number }[] = [];
  const left = payload ? [payload] : [];
  for (let part = left.pop(); part; part = left.pop()) {
    const { mimeType, filename, body } = part;
    const type = mimeType.toLowerCase();
    const isText = type === "text/plain" || type === "text/html";
    // An attached message has parts too: they are not what this one says.
    if (filename !== "" || type === "message/rfc822" || (body.attachmentId && !isText)) {
      if (attachments.length < MAX_ATTACHMENTS) {
        const size = body.size === undefined ? {} : { size: body.size };
        attachments.push({ name: short(filename), type: short(type), ...size });
      }
    } else if (part.parts && part.parts.length > 0) {
      for (const child of [...part.parts].reverse()) left.push(child);
    } else if (isText && body.data !== undefined) {
      (type === "text/plain" ? plain : html).push(decode(part, body.data));
    }
  }
  const written = tidy(plain.join("\n\n"));
  const source = html.join("\n");
  const text = written !== "" ? written : htmlToText(source.slice(0, MAX_HTML));
  const isCut = text.length > MAX_TEXT || (written === "" && source.length > MAX_HTML);
  return { text: cut(text, MAX_TEXT), ...(isCut ? { text_cut: true as const } : {}), attachments };
}

/** Gmail seems to hand out UTF-8 whatever the part says. What is not UTF-8 is read as the part says. */
function decode(part: MessagePart, data: string): string {
  const bytes = Buffer.from(data, "base64url");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    const type = part.headers.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
    const charset = /charset="?([\w.:-]{1,40})/i.exec(type)?.[1] ?? "utf-8";
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      return new TextDecoder().decode(bytes);
    }
  }
}

/**
 * An address header: `Sam <sam@example.com>, "Lee, Kim" <kim@example.com>`,
 * also with comments and groups. Entries without an address are dropped.
 */
export function readPeople(value: string): { list: MailPerson[]; more: boolean } {
  const list: MailPerson[] = [];
  let name = "";
  let address: string | null = null;
  let quoted = false;
  let comment = 0;
  let inside = false;
  let more = value.length > MAX_ADDRESSES;
  const end = () => {
    const email = line(address ?? name);
    if (/^[^\s@]+@[^\s@]+$/.test(email) && email.length <= 320) {
      const known = address === null ? "" : short(name);
      if (list.length < MAX_PEOPLE) list.push({ email, ...(known === "" ? {} : { name: known }) });
      else more = true;
    }
    name = "";
    address = null;
    inside = false;
  };
  const text = value.slice(0, MAX_ADDRESSES);
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quoted || comment > 0) {
      if (c === "\\") {
        i++;
        if (quoted) name += text.charAt(i);
      } else if (quoted) {
        if (c === '"') quoted = false;
        else name += c;
      } else if (c === "(") comment++;
      else if (c === ")") comment--;
    } else if (inside) {
      if (c === ">") inside = false;
      else address += c;
    } else if (c === '"') quoted = true;
    else if (c === "(") comment++;
    else if (c === "<") {
      inside = true;
      address = "";
    } else if (c === "," || c === ";") end();
    // What stood before is the name of a group.
    else if (c === ":") name = "";
    else name += c;
  }
  end();
  return { list, more };
}
