import { createHash } from "node:crypto";
import { htmlToText } from "@deskos/connector-mail";
import { canonicalJson, cutText, type RawItem, shortLine, tidyText } from "@deskos/core";
import type { Resource, ResourceContent, ToolResult } from "./schemas.ts";

/** As for Google Docs. */
const MAX_TEXT = 100_000;
/** Of the text as it came. Cut first: a huge one is not worth cleaning in full. */
const MAX_RAW = MAX_TEXT * 4;
/** As for documents from a folder. Larger ones are data, not something to read. */
const MAX_BYTES = 5 * 1024 * 1024;

/** A tool the owner listed, with the arguments it is always called with. */
export interface ToolCall {
  readonly tool: string;
  readonly args?: Readonly<Record<string, unknown>>;
  /** The owner's name for what comes back. Default: the tool's name. */
  readonly title?: string;
}

/** "not_text": a picture, sound, or other binary data. */
export type Unread = "too_large" | "not_text";

/** What a `docs.document` item holds. All of it is untrusted, but for the names of tools. */
export interface McpDocument {
  readonly id: string;
  readonly type: "document";
  readonly title: string;
  /** Of a resource: the server's address for it. */
  readonly address?: string;
  readonly description?: string;
  /** Of a tool's result: the tool. */
  readonly tool?: string;
  readonly text: string;
  /** `text` is only the beginning. */
  readonly text_cut?: true;
  /** Set when there is no text to read. */
  readonly unread?: Unread;
}

/** What came back: some text, or why there is none. */
export type Contents = { readonly text: string } | { readonly unread: Unread };

/** Hashed: an address can hold names or keys, and the audit log keeps source ids. */
const idOf = (text: string): string => createHash("sha256").update(text).digest("base64url");

export const resourceId = (uri: string): string => `resource:${idOf(uri)}`;
export const isResourceId = (id: string): boolean => id.startsWith("resource:");
/** Other arguments make another document. */
export const resultId = ({ tool, args = {} }: ToolCall): string =>
  `result:${idOf(canonicalJson([tool, args]))}`;

/** What the listing alone says about a resource nobody needs to ask for. Null: ask. */
export function unasked({ mimeType, size }: Resource): Contents | null {
  if (/^(image|audio|video)\//i.test(mimeType ?? "")) return { unread: "not_text" };
  return size !== undefined && size > MAX_BYTES ? { unread: "too_large" } : null;
}

export function resourceContents(contents: readonly ResourceContent[]): Contents {
  const texts = contents.map(textOf).filter((text) => text !== undefined);
  return joined(texts, contents.length > 0);
}

export function toolContents({ content, structuredContent }: ToolResult): Contents {
  const texts = content
    .map((part) => part.text ?? (part.resource && textOf(part.resource)))
    .filter((text) => text !== undefined);
  if (texts.length === 0 && structuredContent !== undefined && structuredContent !== null) {
    // Not indented: indenting grows with the depth, and the server picks the depth.
    return { text: JSON.stringify(structuredContent) };
  }
  return joined(texts, content.length > 0);
}

function textOf({ text, mimeType }: ResourceContent): string | undefined {
  if (text === undefined || !/^text\/html\b/i.test(mimeType ?? "")) return text;
  return htmlToText(cutText(text, MAX_RAW));
}

const joined = (texts: readonly string[], cameWithData: boolean): Contents =>
  texts.length === 0 && cameWithData ? { unread: "not_text" } : { text: texts.join("\n\n") };

export function resourceItem(resource: Resource, contents: Contents): RawItem {
  const { uri, name, title, description, annotations } = resource;
  const at = Date.parse(annotations?.lastModified ?? "");
  const about = shortLine(description ?? "");
  return {
    ...item(resourceId(uri), contents, {
      title: shortLine(title || name || uri),
      address: shortLine(uri),
      ...(about === "" ? {} : { description: about }),
    }),
    // Core takes years of four digits only.
    ...(at > 0 && at < 253_402_300_800_000 ? { occurred_at: new Date(at).toISOString() } : {}),
  };
}

export const resultItem = (call: ToolCall, contents: Contents): RawItem =>
  item(resultId(call), contents, {
    title: shortLine(call.title ?? call.tool),
    tool: call.tool,
  });

export const goneItem = (sourceId: string): RawItem => ({
  source_id: sourceId,
  kind: "docs.document",
  data: { id: sourceId, status: "deleted" },
});

/**
 * Changes when the document does. The time a resource claims to have changed
 * is left out: some servers write the time of the listing.
 */
export const printOf = ({ data }: RawItem): string => idOf(canonicalJson(data)).slice(0, 16);

function item(
  sourceId: string,
  contents: Contents,
  about: Pick<McpDocument, "title" | "address" | "description" | "tool">,
): RawItem {
  const raw = "text" in contents ? contents.text : "";
  const text = tidyText(cutText(raw, MAX_RAW));
  const data: McpDocument = {
    id: sourceId,
    type: "document",
    ...about,
    text: cutText(text, MAX_TEXT),
    ...(text.length > MAX_TEXT || raw.length > MAX_RAW ? { text_cut: true as const } : {}),
    ...("unread" in contents ? { unread: contents.unread } : {}),
  };
  // What the document says, deleted after the retention period (SPEC 9.8).
  return { source_id: sourceId, kind: "docs.document", data, raw: ["text"] };
}
