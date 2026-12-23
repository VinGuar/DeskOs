import { createHash } from "node:crypto";
import type { RawItem } from "@deskos/core";
import { bytesToText, decodeWords, toBytes } from "./charset.ts";
import { readDate } from "./date.ts";
import { type MailMessage, readContent, sourceId } from "./message.ts";
import { parseMail } from "./mime.ts";

/** One of these is in every message that was ever sent. */
const TELLING = ["from", "date", "message-id", "received"];

/**
 * One message as mail programs save it (`.eml`), as an item like Gmail's, but
 * marked as a manual source. Null when it is not a message.
 */
export function readMail(bytes: Buffer): RawItem | null {
  const { headers, body } = parseMail(withoutLead(bytes.toString("latin1")));
  if (!TELLING.some((name) => headers.has(name))) return null;
  const header = (name: string): string | undefined => {
    const value = headers.get(name);
    return value === undefined ? undefined : bytesToText(toBytes(value));
  };
  const content = readContent({ header, decode: decodeWords, body });
  const date = readDate(header("date") ?? "");
  // Made from what is handed over: the same message from two files is one item,
  // and a message that only claims another's id does not replace it.
  const id = createHash("sha256")
    .update(JSON.stringify([date, content]))
    .digest("base64url");
  const data: MailMessage = { id, labels: [], manual_source: true, ...content };
  return {
    source_id: sourceId(id),
    kind: "email.message",
    ...(date === null ? {} : { occurred_at: date }),
    data,
  };
}

/** Drops a UTF-8 mark, empty lines, and the line an mbox file puts before a message. */
function withoutLead(raw: string): string {
  const text = raw.replace(/^\xef\xbb\xbf/, "").replace(/^[\r\n]+/, "");
  if (!text.startsWith("From ")) return text;
  const end = text.indexOf("\n");
  return end === -1 ? "" : text.slice(end + 1);
}
