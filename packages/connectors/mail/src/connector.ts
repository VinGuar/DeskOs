import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  type Clock,
  type Connector,
  type FetchPage,
  type FolderLimits,
  type FolderListing,
  type FoundFile,
  type HealthReport,
  type ItemDescription,
  isGone,
  listFolder,
  openInFolder,
  type RawItem,
  SnapshotStore,
  systemClock,
  type TriageNote,
} from "@deskos/core";
import { z } from "zod";
import { describeMail } from "./describe.ts";
import { readMail } from "./mail-file.ts";
import { MAX_MAIL_BYTES, readMbox } from "./mbox.ts";
import { triageMail } from "./triage.ts";

const LIMITS: FolderLimits = { files: 20_000, entries: 100_000 };
/** Per call: a message can hold 20,000 characters. */
const MAX_ITEMS = 100;
/** A call starts on no further message after this long. The host allows 60 s. */
const ENOUGH_MS = 15_000;
/** For one file in one call. It may have to be downloaded first, or have no message for gigabytes. */
const FILE_MS = 30_000;
/** A file that changed less than this ago may still be being copied. */
const SETTLE_MS = 10_000;
/** How much before a place in a file is compared, to tell whether the file only grew. */
const CHECK_BYTES = 4096;

/** Apple Mail exports a folder `Name.mbox` with a file `mbox` in it. */
const isMailbox = (name: string): boolean => /(?:^|\.)mbox$/i.test(name);
const isWanted = (name: string): boolean => isMailbox(name) || /\.eml$/i.test(name);

export interface MailFilesConnectorOptions {
  id: string;
  /** Full path of the folder. */
  folder: string;
  /** A folder of this connector's own, for what it remembers between calls. */
  stateDir: string;
  clock?: Clock;
  /** For tests. */
  limits?: FolderLimits;
  open?: typeof openFile;
}

const cursorSchema = z.object({
  v: z.literal(1),
  /** The snapshot of what was handed over so far. */
  seen: z.string().regex(/^[0-9a-f]{32}$/),
});

/** Path, time of the last change, size, whether it was read to the end, where to go on, and the check of that place. */
const snapshotSchema = z.object({
  v: z.literal(1),
  files: z.array(
    z.tuple([z.string(), z.number(), z.number(), z.boolean(), z.number(), z.string()]),
  ),
});

/** Where to go on in a mailbox, with a hash of what stands before it. */
interface Place {
  readonly at: number;
  readonly check: string;
}
const START: Place = { at: 0, check: "" };

interface Known {
  readonly mtime: number;
  readonly size: number;
  readonly done: boolean;
  readonly place: Place;
}

/** What one call has so far. */
interface Work {
  readonly items: RawItem[];
  readonly started: number;
}

/** How far one file was read in this call. */
interface Progress {
  place: Place;
  done: boolean;
  moved: boolean;
}

/**
 * Messages from the `.eml` and mbox files in a local folder. It is an import:
 * taking a file away again deletes nothing. Design: DECISIONS.md "Mail from an
 * import folder (M4-T02, part 5b-2)".
 */
export class MailFilesConnector implements Connector {
  readonly id: string;
  readonly kind = "email";
  readonly provider = "mail-files";
  readonly capabilities = ["read"] as const;
  readonly #folder: string;
  readonly #snapshots: SnapshotStore<typeof snapshotSchema>;
  readonly #clock: Clock;
  readonly #limits: FolderLimits;
  readonly #open: typeof openFile;
  /** For `health`, by file, until it can be read or is gone. */
  readonly #failed = new Set<string>();
  readonly #withoutMail = new Set<string>();
  /** The places of messages over the limit, by file. */
  readonly #tooLarge = new Map<string, Set<number>>();

  constructor(opts: MailFilesConnectorOptions) {
    this.id = opts.id;
    this.#folder = opts.folder;
    this.#snapshots = new SnapshotStore(opts.stateDir, snapshotSchema);
    this.#clock = opts.clock ?? systemClock;
    this.#limits = opts.limits ?? LIMITS;
    this.#open = opts.open ?? openFile;
  }

  /** Failures are thrown: the host turns them into a status. */
  /** An item in words, for Ask (F13). */
  describe(item: RawItem): ItemDescription | null {
    return item.kind === "email.message" ? describeMail(item, { provider: "Mail files" }) : null;
  }

  /** What it asks of the owner, for triage (F4). */
  triage(item: RawItem): TriageNote | null {
    return item.kind === "email.message" ? triageMail(item) : null;
  }

  async health(signal: AbortSignal): Promise<HealthReport> {
    const listing = await this.#list(signal);
    let tooLarge = 0;
    for (const places of this.#tooLarge.values()) tooLarge += places.size;
    // Counts only: names of files need not be in the audit log.
    const notes = [
      listing.full && `the folder holds too much: only ${listing.found.size} files are followed`,
      listing.unreadable > 0 &&
        `folders or files that could not be looked at: ${listing.unreadable}`,
      this.#failed.size > 0 && `files that could not be read: ${this.#failed.size}`,
      this.#withoutMail.size > 0 && `files without mail in them: ${this.#withoutMail.size}`,
      tooLarge > 0 && `messages that are too large: ${tooLarge}`,
    ].filter((note) => note !== false);
    if (notes.length > 0) return { status: "degraded", message: notes.join("; ") };
    if (listing.found.size > 0) return { status: "ok" };
    return { status: "ok", message: "no mail files in the folder yet (.eml, .mbox)" };
  }

  async fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    const seen = decodeCursor(raw);
    const loaded = seen === null ? null : await this.#snapshots.load(seen);
    // Without its snapshot a cursor says nothing. Starting over repeats messages, which ingestion allows.
    const known = new Map<string, Known>(
      loaded?.files.map(([file, mtime, size, done, at, check]) => [
        file,
        { mtime, size, done, place: { at, check } },
      ]),
    );
    const work: Work = { items: [], started: this.#clock.now() };
    const listing = await this.#list(signal);
    if (!listing.full && listing.unreadable === 0) {
      for (const file of known.keys()) if (!listing.found.has(file)) known.delete(file);
    }

    let more = false;
    for (const found of this.#changed(known, listing)) {
      if (this.#isEnough(work)) {
        // What failed before waits for the next round, or one broken file would keep this one going.
        more ||= !this.#failed.has(found.path);
        break;
      }
      const progress = await this.#read(found, known.get(found.path)?.place ?? START, work, signal);
      if (progress === null) continue;
      const { place, done } = progress;
      known.set(found.path, { mtime: found.mtime, size: found.size, done, place });
      more ||= !done;
    }
    signal.throwIfAborted();
    const files = [...known]
      .map(([file, k]): z.input<typeof snapshotSchema>["files"][number] => [
        file,
        k.mtime,
        k.size,
        k.done,
        k.place.at,
        k.place.check,
      ])
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const next = await this.#snapshots.save({ v: 1, files }, loaded === null ? null : seen);
    return { items: work.items, next: JSON.stringify({ v: 1, seen: next }), more };
  }

  #isEnough(work: Work): boolean {
    return work.items.length >= MAX_ITEMS || this.#clock.now() - work.started >= ENOUGH_MS;
  }

  async #list(signal: AbortSignal): Promise<FolderListing> {
    const listing = await listFolder(this.#folder, isWanted, this.#limits, signal);
    for (const notes of [this.#failed, this.#withoutMail, this.#tooLarge]) {
      for (const file of notes.keys()) if (!listing.found.has(file)) notes.delete(file);
    }
    return listing;
  }

  /** Files with something left to read. Single messages first: a mailbox can take many calls. */
  #changed(known: ReadonlyMap<string, Known>, listing: FolderListing): FoundFile[] {
    const now = this.#clock.now();
    const rank = (f: FoundFile) =>
      (this.#failed.has(f.path) ? 2 : 0) + (isMailbox(path.posix.basename(f.path)) ? 1 : 0);
    return [...listing.found.values()]
      .filter((f) => {
        if (f.mtime <= now && now - f.mtime < SETTLE_MS) return false;
        const before = known.get(f.path);
        return !before?.done || before.mtime !== f.mtime || before.size !== f.size;
      })
      .sort((a, b) => rank(a) - rank(b) || b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
  }

  /** Null: nothing could be read. The file is left for a later call and holds nothing up. */
  async #read(
    found: FoundFile,
    place: Place,
    work: Work,
    signal: AbortSignal,
  ): Promise<Progress | null> {
    const stop = new AbortController();
    const either = AbortSignal.any([signal, stop.signal]);
    const timer = this.#clock.setTimeout(() => stop.abort(), FILE_MS);
    const progress: Progress = { place, done: false, moved: false };
    try {
      // The race, because a read that hangs in the OS does not notice the signal.
      await Promise.race([
        this.#readFile(found, progress, work, either),
        new Promise<never>((_, reject) => {
          either.addEventListener("abort", () => reject(either.reason), { once: true });
        }),
      ]);
    } catch (err) {
      signal.throwIfAborted();
      if (!progress.moved) {
        // Deleted since it was listed: the next call finds out.
        if (!isGone(err)) this.#failed.add(found.path);
        return null;
      }
    } finally {
      timer.cancel();
      // Whatever still runs must not add to an answer that was given.
      stop.abort();
    }
    this.#failed.delete(found.path);
    return progress;
  }

  async #readFile(
    found: FoundFile,
    progress: Progress,
    work: Work,
    signal: AbortSignal,
  ): Promise<void> {
    const handle = await this.#open(this.#folder, found.path);
    try {
      signal.throwIfAborted();
      if (isMailbox(path.posix.basename(found.path))) {
        await this.#readMailbox(handle, found, progress, work, signal);
        return;
      }
      const isTooLarge = (await handle.stat()).size > MAX_MAIL_BYTES;
      const bytes = isTooLarge ? null : await handle.readFile({ signal });
      signal.throwIfAborted();
      this.#forget(found.path);
      if (!this.#take(found.path, 0, bytes, work)) this.#withoutMail.add(found.path);
      progress.done = true;
    } finally {
      await handle.close();
    }
  }

  async #readMailbox(
    handle: FileHandle,
    found: FoundFile,
    progress: Progress,
    work: Work,
    signal: AbortSignal,
  ): Promise<void> {
    if ((await checkOf(handle, progress.place.at)) !== progress.place.check) {
      // Another file under the same name, or one that was written anew.
      progress.place = START;
    }
    signal.throwIfAborted();
    const from = progress.place.at;
    if (from === 0) this.#forget(found.path);
    let hasMail = from > 0;
    let last = progress.place;
    const chunks = handle.createReadStream({
      start: from,
      autoClose: false,
      highWaterMark: 1024 * 1024,
      signal,
    });
    for await (const mail of readMbox(chunks, { at: from })) {
      const check = await checkOf(handle, mail.end);
      signal.throwIfAborted();
      if (this.#take(found.path, mail.start, mail.bytes, work)) hasMail = true;
      last = progress.place;
      progress.place = { at: mail.end, check };
      progress.moved = true;
      if (mail.end < found.size && this.#isEnough(work)) return;
    }
    signal.throwIfAborted();
    // The last message may have been cut off. When the file grows, it is read again.
    progress.place = last;
    progress.done = true;
    if (!hasMail) this.#withoutMail.add(found.path);
  }

  /** False: not a message. */
  #take(file: string, start: number, bytes: Buffer | null, work: Work): boolean {
    if (bytes === null) {
      const places = this.#tooLarge.get(file) ?? new Set();
      this.#tooLarge.set(file, places.add(start));
      return true;
    }
    const item = readMail(bytes);
    if (item !== null && item !== "discarded") work.items.push(item);
    return item !== null;
  }

  #forget(file: string): void {
    this.#withoutMail.delete(file);
    this.#tooLarge.delete(file);
  }
}

/** Never follows a link where the OS can refuse to. */
/** Never one outside `root`, also when a folder on the way became a link. */
export const openFile = (root: string, file: string): Promise<FileHandle> =>
  openInFolder(root, file);

/** A hash of what stands right before a place in a file, "" at its beginning. */
async function checkOf(handle: FileHandle, at: number): Promise<string> {
  const length = Math.min(at, CHECK_BYTES);
  if (length === 0) return "";
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, at - length);
  return createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("base64url");
}

function decodeCursor(text: string | null): string | null {
  if (text === null) return null;
  try {
    return cursorSchema.safeParse(JSON.parse(text)).data?.seen ?? null;
  } catch {
    return null;
  }
}
