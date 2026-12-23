import {
  cutText as cut,
  oneLine as line,
  shortLine as short,
  tidyText as tidy,
} from "@deskos/core";
import { htmlToText } from "./html.ts";

const MAX_TEXT = 20_000;
/** HTML is mostly markup. Beyond this it is not looked at. */
const MAX_HTML = 2_000_000;
const MAX_PEOPLE = 100;
const MAX_ADDRESSES = 50_000;
const MAX_ATTACHMENTS = 100;
const MAX_REFERENCES = 50;

const MAX_SNIPPET = 200;

export interface MailPerson {
  readonly email: string;
  readonly name?: string;
}

/** What a message says, wherever it was read. All of it is untrusted. */
export interface MailContent {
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

/** What an `email.message` item holds. All of it is untrusted. */
export interface MailMessage extends MailContent {
  readonly id: string;
  readonly thread_id?: string;
  /**
   * Gmail's label ids: `INBOX`, `UNREAD`, `SENT`, `CATEGORY_PROMOTIONS`, or
   * `Label_...` for the owner's own. Outlook mail gets the first three.
   */
  readonly labels: readonly string[];
  /** From a file or a paste, not from a mail service: nothing vouches for its sender or its date. */
  readonly manual_source?: true;
}

export const sourceId = (id: string): string => `message:${id}`;

/** A message, or a part of one that holds more parts. */
export interface MailPart {
  /** Lower case, for example `text/plain`. */
  readonly type: string;
  /** Of a file, else "". */
  readonly name: string;
  /** Not something the message itself says, whatever its type. */
  readonly attached: boolean;
  readonly parts: readonly MailPart[];
  size(): number | undefined;
  /** Decoded. Asked only of parts that are text. */
  text(): string;
}

export interface MailSource {
  header(name: string): string | undefined;
  /** For words in headers that are still encoded. */
  decode?(text: string): string;
  readonly body?: MailPart | undefined;
  /** Default: the beginning of the text. */
  readonly snippet?: string;
}

export function readContent(source: MailSource): MailContent {
  const { header } = source;
  const decode = source.decode ?? ((text: string) => text);
  const people = (name: string) => readPeople(header(name) ?? "", decode);
  const [from] = people("from").list;
  const to = people("to");
  const cc = people("cc");
  const replyTo = people("reply-to").list;
  const messageId = ids(header("message-id"))[0];
  const inReplyTo = ids(header("in-reply-to"))[0];
  const references = ids(header("references")).slice(-MAX_REFERENCES);
  const body = readBody(source.body);
  return {
    subject: short(decode(cut(header("subject") ?? "", MAX_ADDRESSES))),
    ...(from ? { from } : {}),
    ...(replyTo.length > 0 ? { reply_to: replyTo } : {}),
    to: to.list,
    cc: cc.list,
    ...(to.more || cc.more ? { people_omitted: true as const } : {}),
    ...(messageId === undefined ? {} : { message_id: messageId }),
    ...(inReplyTo === undefined ? {} : { in_reply_to: inReplyTo }),
    ...(references.length > 0 ? { references } : {}),
    bulk: header("list-unsubscribe") !== undefined || header("list-id") !== undefined,
    snippet: source.snippet ?? cut(short(body.text), MAX_SNIPPET).trimEnd(),
    ...body,
  };
}

/** The ids between angle brackets. */
function ids(value: string | undefined): string[] {
  return (cut(value ?? "", MAX_ADDRESSES).match(/<[^<>\s]{1,500}>/g) ?? []).map((id) =>
    id.slice(1, -1),
  );
}

type Body = Pick<MailContent, "text" | "text_cut" | "attachments">;

/** The plain text a message comes with, else its HTML as text. */
function readBody(body: MailPart | undefined): Body {
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: { name: string; type: string; size?: number }[] = [];
  const left = body ? [body] : [];
  for (let part = left.pop(); part; part = left.pop()) {
    const { type, name } = part;
    // An attached message has parts too: they are not what this one says.
    if (part.attached || name !== "" || type === "message/rfc822") {
      if (attachments.length < MAX_ATTACHMENTS) {
        const size = part.size();
        attachments.push({
          name: short(name),
          type: short(type),
          ...(size === undefined ? {} : { size }),
        });
      }
    } else if (part.parts.length > 0) {
      for (const child of [...part.parts].reverse()) left.push(child);
    } else if (type === "text/plain") plain.push(part.text());
    else if (type === "text/html") html.push(part.text());
  }
  const written = tidy(plain.join("\n\n"));
  const source = html.join("\n");
  const text = written !== "" ? written : htmlToText(source.slice(0, MAX_HTML));
  const isCut = text.length > MAX_TEXT || (written === "" && source.length > MAX_HTML);
  return { text: cut(text, MAX_TEXT), ...(isCut ? { text_cut: true as const } : {}), attachments };
}

/**
 * An address header: `Sam <sam@example.com>, "Lee, Kim" <kim@example.com>`,
 * also with comments and groups. Entries without an address are dropped. Only
 * names are decoded, so an encoded one cannot pass for an address.
 */
export function readPeople(
  value: string,
  decode: (text: string) => string = (text) => text,
): { list: MailPerson[]; more: boolean } {
  const found: { email: string; name: string }[] = [];
  let name = "";
  let address: string | null = null;
  let quoted = false;
  let comment = 0;
  let inside = false;
  const end = () => {
    found.push({ email: address ?? name, name: address === null ? "" : decode(name) });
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
  const { list, more } = mailPeople(found);
  return { list, more: more || value.length > MAX_ADDRESSES };
}

/** People a service hands out one by one. Entries without a usable address are dropped. */
export function mailPeople(found: Iterable<{ email: string; name: string }>): {
  list: MailPerson[];
  more: boolean;
} {
  const list: MailPerson[] = [];
  for (const person of found) {
    const email = line(cut(person.email, MAX_ADDRESSES));
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 320) continue;
    if (list.length >= MAX_PEOPLE) return { list, more: true };
    const name = short(person.name);
    list.push({ email, ...(name === "" ? {} : { name }) });
  }
  return { list, more: false };
}
