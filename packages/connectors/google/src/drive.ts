import { createHash } from "node:crypto";
import {
  type Clock,
  type Connector,
  describeDocument,
  type FetchPage,
  type HealthReport,
  type ItemDescription,
  type RawItem,
  systemClock,
} from "@deskos/core";
import { type GoogleClient, GoogleFailure } from "./client.ts";
import { type DriveCursor, decodeCursor } from "./drive-cursor.ts";
import { DOCUMENT_TYPES, goneItem, isDocument, toItem } from "./drive-document.ts";
import { endpoints, FILES_PER_PAGE } from "./endpoints.ts";
import { after, answered } from "./resume.ts";
import type { DriveChange, DriveFile, FilePage } from "./schemas.ts";

/** Reading files. `drive.metadata.readonly` would leave out what documents say. */
export const DRIVE_SCOPES = ["https://www.googleapis.com/auth/drive.readonly"] as const;

/** The first listing goes back this far, in seconds. */
const PAST = 90 * 86_400;
/** A call starts on no further document after this long. The host allows 60 s. */
const ENOUGH_MS = 15_000;
/** Google failing on one document this often: it comes without its text. */
const MAX_TRIES = 3;

export interface DriveConnectorOptions {
  id: string;
  client: GoogleClient;
  clock?: Clock;
}

type Listing = NonNullable<DriveCursor["list"]>;

/** What one call may still do, and what it has so far. */
interface Work {
  readonly items: RawItem[];
  readonly started: number;
  requests: number;
}

/**
 * Google Docs and Slides: those edited in the last 90 days once, then what
 * changed, by Drive's list of changes. The text of each takes a request of its
 * own, so a call reads at most 25. Other files are left out.
 * Design: DECISIONS.md "Reading Google Docs (M4-T02, part 4a)".
 */
export class DriveConnector implements Connector {
  readonly id: string;
  readonly kind = "docs";
  readonly provider = "google";
  readonly capabilities = ["read"] as const;
  readonly #client: GoogleClient;
  readonly #clock: Clock;
  /** By document: how often Google failed on it in a row. */
  readonly #failures = new Map<string, number>();
  /** The first listing could not be finished. */
  #stoppedShort = false;

  constructor(opts: DriveConnectorOptions) {
    this.id = opts.id;
    this.#client = opts.client;
    this.#clock = opts.clock ?? systemClock;
  }

  /** Failures are thrown: the host turns them into a status. */
  /** An item in words, for Ask (F13). */
  describe(item: RawItem): ItemDescription | null {
    return item.kind === "docs.document"
      ? describeDocument(item, { provider: "Google Docs" })
      : null;
  }

  async health(signal: AbortSignal): Promise<HealthReport> {
    await this.#client.get(endpoints.driveStart(), signal);
    const count = [...this.#failures.values()].filter((n) => n >= MAX_TRIES).length;
    if (count > 0) {
      return {
        status: "degraded",
        message: `Google failed on the text of ${count} ${count === 1 ? "document" : "documents"}`,
      };
    }
    if (!this.#stoppedShort) return { status: "ok" };
    return {
      status: "degraded",
      message: "some documents from before connecting could not be listed",
    };
  }

  async fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    const cursor = decodeCursor(raw);
    if (cursor === null) return this.#start({}, signal);
    if (cursor.list) return this.#list(cursor, cursor.list, signal);
    try {
      return await this.#changes(cursor, signal);
    } catch (err) {
      // Google says these tokens do not expire. If one is refused all the same, list again,
      // but not right after a listing: that would go round forever.
      const refused = [400, 404, 410].some((status) => answered(err, status));
      if (!refused || cursor.fresh) throw err;
      return this.#start({}, signal);
    }
  }

  async #start(opts: { again?: true }, signal: AbortSignal): Promise<FetchPage> {
    // Asked for before listing, so what is edited meanwhile shows up as a change.
    const { startPageToken } = await this.#client.get(endpoints.driveStart(), signal);
    const from = Math.max(0, Math.floor(this.#clock.now() / 1000) - PAST);
    this.#stoppedShort = false;
    return this.#list({ v: 1, t: startPageToken, fresh: true }, { from, ...opts }, signal);
  }

  /** One page of the first listing. */
  async #list(cursor: DriveCursor, list: Listing, signal: AbortSignal): Promise<FetchPage> {
    const listed: DriveCursor = { v: 1, t: cursor.t, fresh: true };
    let got: FilePage;
    try {
      got = await this.#client.get(endpoints.files(DOCUMENT_TYPES, list.from, list.page), signal);
    } catch (err) {
      // A page token lasts some hours. Twice: new edits matter more than the rest of the old.
      if (list.page === undefined || !answered(err, 400)) throw err;
      if (!list.again) return this.#start({ again: true }, signal);
      this.#stoppedShort = true;
      return { items: [], next: JSON.stringify(listed), more: true };
    }
    const next = got.nextPageToken;
    const files = got.files.map((file) => ({ id: file.id, file }));
    return this.#walk(
      files,
      cursor,
      (handed) => ({ ...listed, list, handed }),
      next === undefined ? listed : { ...listed, list: { ...list, page: next } },
      true,
      signal,
    );
  }

  /** One page of changes. Each document comes as it is now. */
  async #changes(cursor: DriveCursor, signal: AbortSignal): Promise<FetchPage> {
    const got = await this.#client.get(endpoints.driveChanges(cursor.t), signal);
    const t = got.nextPageToken ?? got.newStartPageToken;
    if (t === undefined) {
      throw new GoogleFailure("error", "Google did not say where its changes go on", {
        httpStatus: 200,
      });
    }
    return this.#walk(
      got.changes.flatMap(entryOf),
      cursor,
      (handed) => ({ v: 1, t: cursor.t, ...(cursor.fresh ? { fresh: true } : {}), handed }),
      { v: 1, t },
      got.nextPageToken !== undefined,
      signal,
    );
  }

  /**
   * Hands over the entries not handed over yet: to the end of the page, or as
   * many as one call may. Read again, a page can be in another order, and a
   * file edited since comes again: so what was handed over is known by file
   * and time, not by place.
   */
  async #walk(
    entries: readonly Entry[],
    from: Pick<DriveCursor, "done" | "handed">,
    midway: (handed: string[]) => DriveCursor,
    finished: DriveCursor,
    more: boolean,
    signal: AbortSignal,
  ): Promise<FetchPage> {
    const work: Work = { items: [], started: this.#clock.now(), requests: 0 };
    // Named twice on a page: the later one is the newer.
    const byId = new Map<string, DriveFile | null>();
    for (const { id, file } of entries) {
      byId.delete(id);
      byId.set(id, file);
    }
    const handed = [...(from.handed ?? [])];
    const skip = new Set(handed);
    for (const id of after([...byId.keys()], from.done)) {
      const file = byId.get(id) ?? null;
      const key = handedKey(id, file);
      if (skip.has(key)) continue;
      if (file === null || isDocument(file)) {
        const gone = file === null || file.trashed;
        if (gone) this.#failures.delete(id);
        const item = gone ? goneItem(id) : await this.#read(file, work, signal);
        if (item === "stop") {
          return { items: work.items, next: JSON.stringify(midway(handed)), more: true };
        }
        work.items.push(item);
        handed.push(key);
      }
    }
    return { items: work.items, next: JSON.stringify(finished), more };
  }

  /**
   * One document with its text. "stop": this call has done enough, or met a
   * failure that the next call will meet first.
   */
  async #read(file: DriveFile, work: Work, signal: AbortSignal): Promise<RawItem | "stop"> {
    if (file.capabilities.canDownload === false) return toItem(file, { unread: "refused" });
    const enough = work.requests >= FILES_PER_PAGE || this.#clock.now() - work.started >= ENOUGH_MS;
    if (work.requests > 0 && enough) return "stop";
    const first = work.requests++ === 0;
    try {
      const text = await this.#client.get(endpoints.documentText(file.id), signal);
      this.#failures.delete(file.id);
      return toItem(file, { text });
    } catch (err) {
      signal.throwIfAborted();
      if (answered(err, 404)) {
        this.#failures.delete(file.id);
        return goneItem(file.id);
      }
      if (err instanceof GoogleFailure && err.status === "error" && err.httpStatus !== null) {
        // 200: more than the client takes.
        if (err.httpStatus === 200 || err.reason === "exportSizeLimitExceeded") {
          return toItem(file, { unread: "too_large" });
        }
        if (err.httpStatus === 403) return toItem(file, { unread: "refused" });
        // One document must not hold up the rest forever.
        const failures = (this.#failures.get(file.id) ?? 0) + 1;
        this.#failures.set(file.id, failures);
        if (failures >= MAX_TRIES) return toItem(file, { unread: "failed" });
      }
      if (!first) return "stop";
      throw err;
    }
  }
}

/** A file as it is now, or null when it is gone. */
interface Entry {
  readonly id: string;
  readonly file: DriveFile | null;
}

/** Nothing for a change to a shared drive itself. */
function entryOf({ changeType, fileId, removed, file }: DriveChange): Entry[] {
  if (changeType !== "file" || fileId === undefined) return [];
  // What kind of file it was is not said, so every one that goes is handed over.
  if (removed) return [{ id: fileId, file: null }];
  return file === undefined ? [] : [{ id: fileId, file }];
}

/** A file as handed over: another one once it changes. Short, so a page of them fits a cursor. */
function handedKey(id: string, file: DriveFile | null): string {
  const state = file === null ? "removed" : `${file.trashed}/${file.modifiedTime ?? ""}`;
  return createHash("sha256").update(`${id}\n${state}`).digest("base64url").slice(0, 8);
}
