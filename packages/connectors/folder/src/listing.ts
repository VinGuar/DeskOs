import type { Dirent, Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { ConnectorFailure, errorCode } from "@deskos/core";

/** Files that are text as they are. Others need a parser. */
const EXTENSIONS = new Set([".md", ".markdown", ".txt"]);
export const TYPES_TEXT = [...EXTENSIONS].join(", ");

export interface Limits {
  /** Documents that are followed. */
  readonly documents: number;
  /** Files and folders of any kind that are looked at. */
  readonly entries: number;
}
export const LIMITS: Limits = { documents: 5000, entries: 100_000 };

export interface Found {
  /** From the folder down, with `/` on every OS. */
  readonly path: string;
  /** Epoch ms of the last change. */
  readonly mtime: number;
  readonly size: number;
}

export interface Listing {
  readonly found: ReadonlyMap<string, Found>;
  /** Folders and files that could not be looked at. */
  readonly unreadable: number;
  /** A limit was reached, so there may be more. */
  readonly full: boolean;
}

/**
 * The documents in a folder and the folders in it, upper ones first. Links are
 * not followed, so it never leaves the folder. Names with a leading dot and
 * `node_modules` are left out: they hold settings and other people's packages.
 */
export async function list(root: string, limits: Limits, signal: AbortSignal): Promise<Listing> {
  const found = new Map<string, Found>();
  const folders = [""];
  let unreadable = 0;
  let entries = 0;
  // The array grows while it is walked.
  for (const folder of folders) {
    signal.throwIfAborted();
    let inside: Dirent[];
    try {
      inside = await readdir(path.join(root, folder), { withFileTypes: true });
    } catch (err) {
      if (folder === "") throw rootFailure(err);
      if (!isGone(err)) unreadable++;
      continue;
    }
    inside.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of inside) {
      if (++entries > limits.entries) return { found, unreadable, full: true };
      const { name } = entry;
      if (name.startsWith(".") || name === "node_modules") continue;
      const isDocument = EXTENSIONS.has(path.extname(name).toLowerCase());
      if (entry.isDirectory()) {
        folders.push(`${folder}${name}/`);
        continue;
      }
      // Windows can report files kept in the cloud as links; `lstat` knows better.
      if (!entry.isSymbolicLink() && !(entry.isFile() && isDocument)) continue;
      let stats: Stats;
      try {
        stats = await lstat(path.join(root, folder, name));
      } catch (err) {
        if (!isGone(err)) unreadable++;
        continue;
      }
      if (stats.isDirectory()) folders.push(`${folder}${name}/`);
      if (!stats.isFile() || !isDocument) continue;
      if (found.size >= limits.documents) return { found, unreadable, full: true };
      const at = `${folder}${name}`;
      found.set(at, { path: at, mtime: Math.trunc(stats.mtimeMs), size: stats.size });
    }
  }
  return { found, unreadable, full: false };
}

/** Whether a document that a listing does not show is really gone. */
export async function isMissing(root: string, file: string): Promise<boolean> {
  try {
    await lstat(path.join(root, file));
    return false;
  } catch (err) {
    return isGone(err);
  }
}

export const isGone = (err: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(errorCode(err));

function rootFailure(err: unknown): ConnectorFailure {
  const code = errorCode(err);
  if (code === "ENOENT") return new ConnectorFailure("error", "the folder is not there");
  if (code === "ENOTDIR") return new ConnectorFailure("error", "the path is not a folder");
  const reason = code === "" ? "" : ` (${code})`;
  return new ConnectorFailure("error", `could not read the folder${reason}`);
}
