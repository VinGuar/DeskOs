import { cutText as cut, type RawItem, shortLine as short, tidyText as tidy } from "@deskos/core";
import type { DriveFile, DriveUser } from "./schemas.ts";

const MAX_TEXT = 100_000;
const MAX_OWNERS = 20;

/** The Google types that are mostly text, which Google hands out as plain text. */
const TYPES: Readonly<Record<string, "document" | "presentation">> = {
  "application/vnd.google-apps.document": "document",
  "application/vnd.google-apps.presentation": "presentation",
};
export const DOCUMENT_TYPES = Object.keys(TYPES);
export const isDocument = (file: DriveFile): boolean => Object.hasOwn(TYPES, file.mimeType);

export interface DocumentPerson {
  readonly email?: string;
  readonly name?: string;
}

/**
 * Why a document comes without its text. "refused": its owner lets nobody copy
 * it, or Google said no. "too_large": over Google's limit. "failed": Google
 * kept failing on it.
 */
export type Unread = "refused" | "too_large" | "failed";

/** What a `docs.document` item holds. All of it is untrusted. */
export interface DocsDocument {
  readonly id: string;
  readonly type: "document" | "presentation";
  readonly title: string;
  readonly link?: string;
  readonly owned_by_me: boolean;
  readonly owners: readonly DocumentPerson[];
  readonly edited_by?: DocumentPerson;
  readonly text: string;
  /** `text` is only the beginning. */
  readonly text_cut?: true;
  /** Set when `text` could not be read. */
  readonly unread?: Unread;
}

const sourceId = (id: string): string => `document:${id}`;

/** A document that is deleted, in the trash, or no longer shared with the owner. */
export function goneItem(id: string): RawItem {
  return { source_id: sourceId(id), kind: "docs.document", data: { id, status: "deleted" } };
}

export function toItem(file: DriveFile, read: { text: string } | { unread: Unread }): RawItem {
  const at = Date.parse(file.modifiedTime ?? "");
  const text = "text" in read ? tidy(read.text) : "";
  const editor = file.lastModifyingUser && person(file.lastModifyingUser);
  const data: DocsDocument = {
    id: file.id,
    type: TYPES[file.mimeType] ?? "document",
    title: short(file.name),
    ...(file.webViewLink?.startsWith("https://") ? { link: file.webViewLink } : {}),
    owned_by_me: file.ownedByMe ?? false,
    owners: file.owners.slice(0, MAX_OWNERS).map(person),
    ...(editor ? { edited_by: editor } : {}),
    text: cut(text, MAX_TEXT),
    ...(text.length > MAX_TEXT ? { text_cut: true as const } : {}),
    ...("unread" in read ? { unread: read.unread } : {}),
  };
  return {
    source_id: sourceId(file.id),
    kind: "docs.document",
    // Core takes years of four digits only.
    ...(at > 0 && at < 253_402_300_800_000 ? { occurred_at: new Date(at).toISOString() } : {}),
    data,
    // What the document says, deleted after the retention period (SPEC 9.8).
    raw: ["text"],
  };
}

const person = ({ emailAddress, displayName }: DriveUser): DocumentPerson => ({
  ...(emailAddress ? { email: short(emailAddress) } : {}),
  ...(displayName ? { name: short(displayName) } : {}),
});
