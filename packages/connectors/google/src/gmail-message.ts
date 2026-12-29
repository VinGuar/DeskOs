import {
  decodeEntities,
  type MailMessage,
  type MailPart,
  readContent,
  sourceId,
} from "@deskos/connector-mail";
import { type RawItem, shortLine } from "@deskos/core";
import type { GmailMessage, MessagePart } from "./schemas.ts";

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
    // What somebody wrote, deleted after the retention period (SPEC 9.8).
    raw: ["snippet", "text"],
  };
}

export function readMessage(message: GmailMessage): MailMessage {
  const { payload } = message;
  return {
    id: message.id,
    ...(message.threadId === undefined ? {} : { thread_id: message.threadId }),
    labels: message.labelIds,
    ...readContent({
      header: (name) => payload?.headers.find((h) => h.name.toLowerCase() === name)?.value,
      body: payload && toPart(payload),
      // Gmail writes it as HTML text.
      snippet: shortLine(decodeEntities(message.snippet)),
    }),
  };
}

function toPart(part: MessagePart): MailPart {
  const { mimeType, filename, body, parts } = part;
  const type = mimeType.toLowerCase();
  const isText = type === "text/plain" || type === "text/html";
  return {
    type,
    name: filename,
    attached: body.attachmentId !== undefined && !isText,
    parts: (parts ?? []).map(toPart),
    size: () => body.size,
    text: () => (body.data === undefined ? "" : decode(part, body.data)),
  };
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
