import type { MailContent } from "./message.ts";

const CRLF = "\r\n";
/** With the 12 characters around it, an encoded word stays under the 75 allowed. */
const WORD_BYTES = 45;
const MAX_PLAIN_SUBJECT = 60;

/** An address every mail service takes, with nothing in it that could end a header. */
export function isPlainAddress(address: string): boolean {
  return (
    address.length <= 254 &&
    /^[\w.!#$%&'*+/=?^`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/.test(address)
  );
}

export interface MailToSend {
  /** Without it the service has to fill in whose mailbox it is. */
  readonly from?: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly date: Date;
  /** The message this one answers. */
  readonly answers?: Pick<MailContent, "message_id" | "in_reply_to" | "references">;
}

/**
 * A plain text message in the form mail travels in (RFC 5322), all ASCII.
 * Throws on an address that is not plain. The rest cannot break out of its place.
 */
export function composeMail(mail: MailToSend): string {
  const from = mail.from === undefined ? [] : [mail.from];
  for (const address of [...from, ...mail.to]) {
    if (!isPlainAddress(address)) throw new Error("not a plain email address");
  }
  const lines = [
    ...from.map((address) => `From: ${address}`),
    `To: ${mail.to.join(`,${CRLF} `)}`,
    `Subject: ${encodeText(mail.subject)}`,
    `Date: ${mail.date.toUTCString().replace("GMT", "+0000")}`,
    ...threadHeaders(mail.answers ?? {}),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(mail.text.replace(/\r\n?|\n/g, CRLF)),
    "",
  ];
  return lines.join(CRLF);
}

/** What puts it in the same thread everywhere: the ids of the messages before it. */
function threadHeaders(answers: NonNullable<MailToSend["answers"]>): string[] {
  const { message_id: id, in_reply_to: before, references } = answers;
  if (id === undefined || !isPlainId(id)) return [];
  const earlier = references ?? (before === undefined ? [] : [before]);
  const all = [...new Set([...earlier.filter(isPlainId), id])];
  return [`In-Reply-To: <${id}>`, `References: ${all.map((r) => `<${r}>`).join(`${CRLF} `)}`];
}

const isPlainId = (id: string): boolean => /^[\x21-\x7e]{1,500}$/.test(id) && !/[<>]/.test(id);

/** Header text: as it is when short and simple, else as encoded words (RFC 2047). */
function encodeText(text: string): string {
  if (text.length <= MAX_PLAIN_SUBJECT && /^[\x20-\x7e]*$/.test(text) && !text.includes("=?")) {
    return text;
  }
  const words: string[] = [];
  let word = "";
  for (const char of text) {
    if (Buffer.byteLength(word + char) > WORD_BYTES) {
      words.push(word);
      word = "";
    }
    word += char;
  }
  words.push(word);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString("base64")}?=`).join(`${CRLF} `);
}

function base64Lines(text: string): string {
  return (
    Buffer.from(text)
      .toString("base64")
      .match(/.{1,76}/g) ?? []
  ).join(CRLF);
}
