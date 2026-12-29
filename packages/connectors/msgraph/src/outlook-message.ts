import {
  type MailMessage,
  type MailPart,
  mailPeople,
  readContent,
  sourceId,
} from "@deskos/connector-mail";
import { type RawItem, shortLine } from "@deskos/core";
import type { GraphAttachment, GraphMessage, GraphPerson } from "./schemas.ts";

/** The only headers used. People come from Graph's own fields. */
const HEADERS = new Set(["in-reply-to", "references", "list-unsubscribe", "list-id"]);

/** Ids of the folders that say something about a message in them. */
export interface Places {
  readonly inbox: string;
  readonly sent: string;
}

/** A message that is gone, or in the deleted items or junk mail. */
export function goneItem(id: string): RawItem {
  return { source_id: sourceId(id), kind: "email.message", data: { id, status: "deleted" } };
}

export function toItem(
  message: GraphMessage,
  attachments: readonly GraphAttachment[],
  places: Places,
): RawItem {
  const at = Date.parse(message.receivedDateTime ?? "");
  return {
    source_id: sourceId(message.id),
    kind: "email.message",
    // Core takes years of four digits only.
    ...(at > 0 && at < 253_402_300_800_000 ? { occurred_at: new Date(at).toISOString() } : {}),
    data: readMessage(message, attachments, places),
    // What somebody wrote, deleted after the retention period (SPEC 9.8).
    raw: ["snippet", "text"],
  };
}

export function readMessage(
  message: GraphMessage,
  attachments: readonly GraphAttachment[],
  places: Places,
): MailMessage {
  const [from] = people([message.from]).list;
  const to = people(message.toRecipients);
  const cc = people(message.ccRecipients);
  const replyTo = people(message.replyTo).list;
  const isHtml = message.body?.contentType?.toLowerCase() === "html";
  const said = message.body?.content ?? "";
  const body = part({ type: isHtml ? "text/html" : "text/plain", text: () => said });
  const files = attachments.map((a) =>
    part({
      type: a.contentType ?? "",
      name: a.name ?? "",
      attached: true,
      size: () => a.size ?? undefined,
    }),
  );
  return {
    id: message.id,
    ...(message.conversationId ? { thread_id: message.conversationId } : {}),
    labels: labelsOf(message, places),
    ...readContent({
      header: (name) => header(message, name),
      body: part({ type: "multipart/mixed", parts: [body, ...files] }),
      ...(message.bodyPreview ? { snippet: shortLine(message.bodyPreview) } : {}),
    }),
    ...(from ? { from } : {}),
    ...(replyTo.length > 0 ? { reply_to: replyTo } : {}),
    to: to.list,
    cc: cc.list,
    ...(to.more || cc.more ? { people_omitted: true as const } : {}),
  };
}

function header(message: GraphMessage, name: string): string | undefined {
  if (name === "subject") return message.subject ?? undefined;
  if (name === "message-id") return message.internetMessageId ?? undefined;
  if (!HEADERS.has(name)) return undefined;
  const found = message.internetMessageHeaders?.find((h) => h.name?.toLowerCase() === name);
  return found && (found.value ?? "");
}

/** In Gmail's words, so whoever reads mail needs only one set of them. */
function labelsOf(message: GraphMessage, places: Places): string[] {
  const { parentFolderId, isRead } = message;
  return [
    ...(parentFolderId === places.inbox ? ["INBOX"] : []),
    ...(parentFolderId === places.sent ? ["SENT"] : []),
    ...(isRead === false ? ["UNREAD"] : []),
  ];
}

const people = (list: readonly GraphPerson[] | null | undefined) =>
  mailPeople(
    (list ?? []).map((p) => ({
      email: p?.emailAddress?.address ?? "",
      name: p?.emailAddress?.name ?? "",
    })),
  );

const part = (known: Partial<MailPart> & Pick<MailPart, "type">): MailPart => ({
  name: "",
  attached: false,
  parts: [],
  size: () => undefined,
  text: () => "",
  ...known,
});
