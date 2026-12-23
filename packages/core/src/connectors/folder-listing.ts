import { constants, type Dirent, type Stats } from "node:fs";
import { type FileHandle, lstat, open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { errorCode } from "../storage/atomic.ts";
import { ConnectorFailure } from "./connector.ts";

export interface FolderLimits {
  /** Wanted files that are followed. */
  readonly files: number;
  /** Files and folders of any kind that are looked at. */
  readonly entries: number;
}

export interface FoundFile {
  /** From the folder down, with `/` on every OS. */
  readonly path: string;
  /** Epoch ms of the last change. */
  readonly mtime: number;
  readonly size: number;
}

export interface FolderListing {
  readonly found: ReadonlyMap<string, FoundFile>;
  /** Folders and files that could not be looked at. */
  readonly unreadable: number;
  /** A limit was reached, so there may be more. */
  readonly full: boolean;
}

/**
 * The wanted files in a folder and the folders in it, upper ones first. Links are
 * not followed, so it never leaves the folder. Names with a leading dot and
 * `node_modules` are left out: they hold settings and other people's packages.
 */
export async function listFolder(
  root: string,
  isWanted: (name: string) => boolean,
  limits: FolderLimits,
  signal: AbortSignal,
): Promise<FolderListing> {
  const found = new Map<string, FoundFile>();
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
      const wanted = isWanted(name);
      if (entry.isDirectory()) {
        folders.push(`${folder}${name}/`);
        continue;
      }
      // Windows can report files kept in the cloud as links; `lstat` knows better.
      if (!entry.isSymbolicLink() && !(entry.isFile() && wanted)) continue;
      let stats: Stats;
      try {
        stats = await lstat(path.join(root, folder, name));
      } catch (err) {
        if (!isGone(err)) unreadable++;
        continue;
      }
      if (stats.isDirectory()) folders.push(`${folder}${name}/`);
      if (!stats.isFile() || !wanted) continue;
      if (found.size >= limits.files) return { found, unreadable, full: true };
      const at = `${folder}${name}`;
      found.set(at, { path: at, mtime: Math.trunc(stats.mtimeMs), size: stats.size });
    }
  }
  return { found, unreadable, full: false };
}

/**
 * Opens, read only, a file `listFolder` found. A folder on the way may have
 * been swapped for a link since, and Windows cannot refuse to follow one, so
 * the file opened must be the very one that is inside the folder now.
 */
export async function openInFolder(root: string, file: string): Promise<FileHandle> {
  const full = path.join(root, file);
  const handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw new Error("not a file");
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(full)]);
    const rel = path.relative(realRoot, realFile);
    const inside =
      rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    const there = inside ? await stat(realFile, { bigint: true }) : null;
    if (there === null || there.ino !== opened.ino || there.dev !== opened.dev) {
      throw new Error("the file is no longer inside the folder");
    }
    return handle;
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/** Whether a file that a listing does not show is really gone. */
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
