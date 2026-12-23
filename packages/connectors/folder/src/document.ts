import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { cutText, type RawItem, shortLine, tidyText } from "@deskos/core";
import type { Found } from "./listing.ts";

/** Of a file. Larger ones are data, not something to read. */
export const MAX_BYTES = 5 * 1024 * 1024;
/** As for Google Docs. */
const MAX_TEXT = 100_000;

/** "not_text": the file holds something else than its name says. */
export type Unread = "too_large" | "not_text";

/** What a `docs.document` item holds. All of it is untrusted. */
export interface FolderDocument {
  readonly id: string;
  readonly type: "document";
  /** The file's name without its ending. */
  readonly title: string;
  /** From the connector's folder down, with `/` on every OS. */
  readonly path: string;
  readonly text: string;
  /** `text` is only the beginning. */
  readonly text_cut?: true;
  /** Set when `text` could not be read. */
  readonly unread?: Unread;
}

/** The contents of a file, or null when it is too large. Never follows a link where the OS can refuse to. */
export async function readContents(
  root: string,
  file: string,
  signal: AbortSignal,
): Promise<Buffer | null> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(path.join(root, file), flags);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error("not a file");
    if (stats.size > MAX_BYTES) return null;
    return await handle.readFile({ signal });
  } finally {
    await handle.close();
  }
}

/** Hashed: the audit log keeps source ids and need not hold the names of files. */
const idOf = (file: string): string => createHash("sha256").update(file).digest("base64url");
const sourceId = (id: string): string => `document:${id}`;

export function goneItem(file: string): RawItem {
  const id = idOf(file);
  return { source_id: sourceId(id), kind: "docs.document", data: { id, status: "deleted" } };
}

export function toItem({ path: file, mtime }: Found, contents: Buffer | null): RawItem {
  const id = idOf(file);
  const raw = contents === null ? null : decode(contents);
  // Cut first: a huge text is not worth cleaning in full.
  const text = tidyText(cutText(raw ?? "", MAX_TEXT * 4));
  const isCut = text.length > MAX_TEXT || (raw ?? "").length > MAX_TEXT * 4;
  const data: FolderDocument = {
    id,
    type: "document",
    title: shortLine(path.posix.parse(file).name),
    path: shortLine(file),
    text: cutText(text, MAX_TEXT),
    ...(isCut ? { text_cut: true as const } : {}),
    ...(contents === null ? { unread: "too_large" as const } : {}),
    ...(contents !== null && raw === null ? { unread: "not_text" as const } : {}),
  };
  return {
    source_id: sourceId(id),
    kind: "docs.document",
    // Core takes years of four digits only.
    ...(mtime > 0 && mtime < 253_402_300_800_000
      ? { occurred_at: new Date(mtime).toISOString() }
      : {}),
    data,
  };
}

/** UTF-8, UTF-16 when it is marked as such, else the old Windows encoding. Null: not text. */
function decode(bytes: Buffer): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}
