import { createHash } from "node:crypto";
import path from "node:path";
import {
  type Clock,
  type Connector,
  describeDocument,
  type FetchPage,
  type FolderLimits,
  type FolderListing,
  type FoundFile,
  type HealthReport,
  type ItemDescription,
  isGone,
  isMissing,
  listFolder,
  type RawItem,
  SnapshotStore,
  systemClock,
} from "@deskos/core";
import { z } from "zod";
import { goneItem, readContents, toItem } from "./document.ts";

/** Files that are text as they are. Others need a parser. */
const EXTENSIONS = new Set([".md", ".markdown", ".txt"]);
const TYPES_TEXT = [...EXTENSIONS].join(", ");
const LIMITS: FolderLimits = { files: 5000, entries: 100_000 };

/** Per call: a document can hold 100,000 characters. */
const MAX_ITEMS = 100;
/** A call starts on no further document after this long. The host allows 60 s. */
const ENOUGH_MS = 15_000;
/** For one file. One that is kept in the cloud is downloaded when it is read, which can hang. */
const READ_MS = 10_000;

export interface FolderConnectorOptions {
  id: string;
  /** Full path of the folder. */
  folder: string;
  /** A folder of this connector's own, for what it remembers between calls. */
  stateDir: string;
  clock?: Clock;
  /** For tests. */
  limits?: FolderLimits;
  read?: typeof readContents;
}

const cursorSchema = z.object({
  v: z.literal(1),
  /** The snapshot of what was handed over so far. */
  seen: z.string().regex(/^[0-9a-f]{32}$/),
});

/** Path, time of the last change, size, and hash of the contents ("" when they were not read). */
const snapshotSchema = z.object({
  v: z.literal(1),
  files: z.array(z.tuple([z.string(), z.number(), z.number(), z.string()])),
});

interface Known {
  readonly mtime: number;
  readonly size: number;
  readonly hash: string;
}

/**
 * The text files in a local folder as documents. The folder is listed each
 * time and compared with a snapshot of what was handed over before; only files
 * with another time or size are read. Design: DECISIONS.md "Documents from a
 * local folder (M4-T02, part 5a)".
 */
export class FolderConnector implements Connector {
  readonly id: string;
  readonly kind = "docs";
  readonly provider = "folder";
  readonly capabilities = ["read"] as const;
  readonly #folder: string;
  readonly #snapshots: SnapshotStore<typeof snapshotSchema>;
  readonly #clock: Clock;
  readonly #limits: FolderLimits;
  readonly #readContents: typeof readContents;
  /** Files that could not be read, until they can be or are gone. */
  readonly #failed = new Set<string>();

  constructor(opts: FolderConnectorOptions) {
    this.id = opts.id;
    this.#folder = opts.folder;
    this.#snapshots = new SnapshotStore(opts.stateDir, snapshotSchema);
    this.#clock = opts.clock ?? systemClock;
    this.#limits = opts.limits ?? LIMITS;
    this.#readContents = opts.read ?? readContents;
  }

  /** Failures are thrown: the host turns them into a status. */
  /** An item in words, for Ask (F13). */
  describe(item: RawItem): ItemDescription | null {
    return item.kind === "docs.document" ? describeDocument(item, { provider: "Folder" }) : null;
  }

  async health(signal: AbortSignal): Promise<HealthReport> {
    const listing = await this.#list(signal);
    // Counts only: names of files need not be in the audit log.
    const notes = [
      listing.full &&
        `the folder holds too much: only ${listing.found.size} documents are followed`,
      listing.unreadable > 0 &&
        `folders or files that could not be looked at: ${listing.unreadable}`,
      this.#failed.size > 0 && `documents that could not be read: ${this.#failed.size}`,
    ].filter((note) => note !== false);
    if (notes.length > 0) return { status: "degraded", message: notes.join("; ") };
    if (listing.found.size > 0) return { status: "ok" };
    return { status: "ok", message: `no documents in the folder yet (${TYPES_TEXT})` };
  }

  async fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    const seen = decodeCursor(raw);
    const loaded = seen === null ? null : await this.#snapshots.load(seen);
    // Without its snapshot a cursor says nothing. Starting over repeats documents, which ingestion allows.
    const known = new Map<string, Known>(
      loaded?.files.map(([file, mtime, size, hash]) => [file, { mtime, size, hash }]),
    );
    const started = this.#clock.now();
    const listing = await this.#list(signal);
    const items: RawItem[] = [];
    const isFull = () => items.length >= MAX_ITEMS;

    let more = false;
    for (const file of await this.#gone(known, listing, signal)) {
      if (isFull()) {
        more = true;
        break;
      }
      known.delete(file);
      items.push(goneItem(file));
    }
    for (const found of this.#changed(known, listing)) {
      const before = known.get(found.path);
      if (isFull() || this.#clock.now() - started >= ENOUGH_MS) {
        // What failed before waits for the next round, or one broken file would keep this one going.
        more ||= !this.#failed.has(found.path);
        break;
      }
      const contents = await this.#read(found, signal);
      if (contents === "failed") continue;
      const hash =
        contents === null ? "" : createHash("sha256").update(contents).digest("base64url");
      known.set(found.path, { mtime: found.mtime, size: found.size, hash });
      // Copying and syncing often change only the time.
      if (before === undefined || hash === "" || before.hash !== hash) {
        items.push(toItem(found, contents));
      }
    }
    signal.throwIfAborted();
    const files = [...known]
      .map(([file, k]): [string, number, number, string] => [file, k.mtime, k.size, k.hash])
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const next = await this.#snapshots.save({ v: 1, files }, loaded === null ? null : seen);
    return { items, next: JSON.stringify({ v: 1, seen: next }), more };
  }

  async #list(signal: AbortSignal): Promise<FolderListing> {
    const listing = await listFolder(
      this.#folder,
      (name) => EXTENSIONS.has(path.extname(name).toLowerCase()),
      this.#limits,
      signal,
    );
    for (const file of this.#failed) if (!listing.found.has(file)) this.#failed.delete(file);
    return listing;
  }

  /** Known documents that are gone, not only out of sight. */
  async #gone(
    known: ReadonlyMap<string, Known>,
    listing: FolderListing,
    signal: AbortSignal,
  ): Promise<string[]> {
    const missing = [...known.keys()].filter((file) => !listing.found.has(file));
    if (!listing.full && listing.unreadable === 0) return missing;
    const gone: string[] = [];
    for (const file of missing) {
      signal.throwIfAborted();
      if (await isMissing(this.#folder, file)) gone.push(file);
    }
    return gone;
  }

  /** New and changed documents, the latest first, those that failed before last. */
  #changed(known: ReadonlyMap<string, Known>, listing: FolderListing): FoundFile[] {
    const late = (f: FoundFile) => (this.#failed.has(f.path) ? 1 : 0);
    return [...listing.found.values()]
      .filter((f) => {
        const before = known.get(f.path);
        return before === undefined || before.mtime !== f.mtime || before.size !== f.size;
      })
      .sort((a, b) => late(a) - late(b) || b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
  }

  /** Null: too large. A file that fails is left for a later call and holds nothing up. */
  async #read(found: FoundFile, signal: AbortSignal): Promise<Buffer | null | "failed"> {
    const stop = new AbortController();
    const either = AbortSignal.any([signal, stop.signal]);
    const timer = this.#clock.setTimeout(() => stop.abort(), READ_MS);
    try {
      // The race, because a read that hangs in the OS does not notice the signal.
      const contents = await Promise.race([
        this.#readContents(this.#folder, found.path, either),
        new Promise<never>((_, reject) => {
          either.addEventListener("abort", () => reject(either.reason), { once: true });
        }),
      ]);
      this.#failed.delete(found.path);
      return contents;
    } catch (err) {
      signal.throwIfAborted();
      // Deleted since it was listed: the next call finds out.
      if (!isGone(err)) this.#failed.add(found.path);
      return "failed";
    } finally {
      timer.cancel();
    }
  }
}

function decodeCursor(text: string | null): string | null {
  if (text === null) return null;
  try {
    return cursorSchema.safeParse(JSON.parse(text)).data?.seen ?? null;
  } catch {
    return null;
  }
}
