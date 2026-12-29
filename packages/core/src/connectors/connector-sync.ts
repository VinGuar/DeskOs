import path from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.ts";
import { operationalShape } from "../entities/jobs.ts";
import { CorruptRecordError, JsonStore } from "../storage/json-store.ts";
import { KeyedLock } from "../util/keyed-lock.ts";
import { CONNECTOR_ID_PATTERN, ConnectorFailure, type FetchPage } from "./connector.ts";
import { ConnectorError, type ConnectorHost } from "./connector-host.ts";
import { type SyncedItemStore, seenKey } from "./synced-items.ts";

/** Pages read in one sync. What is left waits for the next one. */
export const DEFAULT_MAX_PAGES = 50;
const FIRST_WAIT_MS = 30_000;
const LONGEST_BACKOFF_MS = 60 * 60_000;
/** No wait is longer, whatever a source asks for or a wrong clock wrote down. */
const LONGEST_WAIT_MS = 24 * 60 * 60_000;
const MAX_ERROR_CHARS = 500;

const isoInstant = z.iso.datetime({ offset: true });

/** Where a connector's sync stands. Its id is the connector's. */
export const syncStateSchema = z.looseObject({
  ...operationalShape,
  /** Everything before it is stored. */
  cursor: z.string().nullable(),
  /** The source had more when the last sync ended. */
  more: z.boolean(),
  last_ok_at: isoInstant.nullable(),
  /** Failed syncs in a row. */
  failures: z.number().int().nonnegative(),
  /** A forget did not end: the items are deleted before anything else. */
  clearing: z.literal(true).optional(),
  /** The last failure. Null once a sync works again. */
  error: z
    .object({
      kind: z.enum(["unauthorized", "rate_limited", "error"]),
      message: z.string(),
      at: isoInstant,
      /** Not asked again before this. */
      retry_at: isoInstant,
    })
    .nullable(),
});
export type SyncState = z.output<typeof syncStateSchema>;

/** A connector's complete listings, by prefix: those under way, and the last one that ended. */
const listingsSchema = z.looseObject({
  ...operationalShape,
  listings: z.array(
    z.object({
      prefix: z.string().min(1),
      mark: z.string().min(1),
      from: isoInstant.optional(),
      to: isoInstant.optional(),
      /** Swept. Its pages, read again, delete nothing more. */
      ended: z.boolean(),
      /** `seenKey` of every item its pages named so far. */
      seen: z.array(z.string()),
    }),
  ),
});
type Listings = z.output<typeof listingsSchema>;
type ListingEntry = Listings["listings"][number];

export type SyncOutcome =
  /** Everything the source had is stored. */
  | "ok"
  /** The page limit was reached. The next sync goes on from there. */
  | "more"
  /** Too early after a failure: nothing was asked. */
  | "waiting"
  /** Reading is turned off for this connector. */
  | "off"
  | "stopped"
  | "failed";

export interface SyncResult {
  readonly outcome: SyncOutcome;
  readonly pages: number;
  readonly added: number;
  readonly changed: number;
  readonly removed: number;
  /** For "failed" and "waiting": when it may be tried again. */
  readonly retryAt?: string;
}

export interface ConnectorSyncOptions {
  /** The workspace's `.deskos` folder. Records go in `sync/` under it. */
  internalDir: string;
  /** Both must belong to the same workspace. */
  host: ConnectorHost;
  items: SyncedItemStore;
  clock?: Clock;
  maxPages?: number;
  /** From 0 up to 1, spreads retries out. Default Math.random. */
  random?: () => number;
  onError?: (err: unknown) => void;
}

/**
 * Brings a workspace's connectors up to date, one call per connector and
 * sync. A cursor is saved only after the items before it, so a sync that is
 * cut off reads some of them again and loses none. When to sync is the
 * caller's business. Design: DECISIONS.md "Sync engine (M4-T07, part 1)".
 */
export class ConnectorSync {
  readonly #host: ConnectorHost;
  readonly #items: SyncedItemStore;
  readonly #store: JsonStore<typeof syncStateSchema>;
  readonly #listings: JsonStore<typeof listingsSchema>;
  readonly #clock: Clock;
  readonly #maxPages: number;
  readonly #random: () => number;
  readonly #onError: (err: unknown) => void;
  readonly #lock = new KeyedLock();
  readonly #running = new Map<string, { stop: AbortController; result: Promise<SyncResult> }>();
  /** The disk's copy, or a newer one it would not take: a full disk must not undo a wait. */
  readonly #states = new Map<string, SyncState>();

  constructor(opts: ConnectorSyncOptions) {
    if (opts.items.workspaceId !== opts.host.workspaceId) {
      throw new Error("item store belongs to another workspace");
    }
    this.#host = opts.host;
    this.#items = opts.items;
    this.#clock = opts.clock ?? systemClock;
    this.#store = new JsonStore(path.join(opts.internalDir, "sync"), syncStateSchema, {
      clock: this.#clock,
    });
    this.#listings = new JsonStore(path.join(opts.internalDir, "listings"), listingsSchema, {
      clock: this.#clock,
    });
    this.#maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
    if (!(Number.isInteger(this.#maxPages) && this.#maxPages > 0)) {
      throw new Error("maxPages must be a positive integer");
    }
    this.#random = opts.random ?? Math.random;
    this.#onError = opts.onError ?? (() => {});
  }

  /**
   * Reads what is new. A failure at the source is a result, not an error.
   * While one runs for the same connector, that one's result is returned.
   * `now` skips the wait after a failure, but never one the source asked for.
   */
  sync(id: string, opts: { signal?: AbortSignal; now?: boolean } = {}): Promise<SyncResult> {
    const running = this.#running.get(id);
    if (running) return running.result;
    const stop = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal;
    const result = this.#lock
      .run(id, () => this.#sync(id, signal, opts.now ?? false))
      .finally(() => this.#running.delete(id));
    this.#running.set(id, { stop, result });
    return result;
  }

  isRunning(id: string): boolean {
    return this.#running.has(id);
  }

  /** Undefined: never synced. */
  state(id: string): Promise<SyncState | undefined> {
    return this.#load(id);
  }

  /**
   * Deletes what somebody wrote from items older than `olderThanMs`, keeping
   * the rest of them (SPEC 9.8). Waits for a sync of the connector that runs.
   * Returns how many items were purged.
   */
  purge(id: string, olderThanMs: number): Promise<number> {
    return this.#lock.run(id, () => this.#items.purge(id, this.#clock.now() - olderThanMs));
  }

  /** Connectors with a sync state or items here, also ones no longer configured. */
  async known(): Promise<string[]> {
    const ids = new Set(await this.#items.connectorIds());
    for (const id of await this.#store.ids()) {
      if (CONNECTOR_ID_PATTERN.test(id)) ids.add(id);
    }
    return [...ids].sort();
  }

  /**
   * Deletes a connector's items and starts over next time: after a disconnect,
   * or a sign-in with another account. A sync that runs is stopped first.
   * `also` deletes what else the connector kept, while no sync of it runs.
   * When deleting fails, or DeskOS stops in the middle, the next sync deletes
   * first: the items of one account must never stay under another's.
   */
  forget(id: string, also?: () => Promise<void>): Promise<void> {
    this.#running.get(id)?.stop.abort();
    return this.#lock.run(id, async () => {
      // The cursor goes first: items without one are read again, a cursor without items loses them.
      const known = await this.#load(id);
      if (known !== undefined) await this.#save({ ...this.#fresh(id), clearing: true });
      await this.#items.clear(id);
      await this.#listings.delete(id);
      await also?.();
      await this.#store.delete(id);
      this.#states.delete(id);
    });
  }

  async #sync(id: string, signal: AbortSignal, now: boolean): Promise<SyncResult> {
    const total = { pages: 0, added: 0, changed: 0, removed: 0 };
    const info = this.#host.get(id);
    if (!info) throw new ConnectorError(id, "not_found", "no such connector in this workspace");
    const { config } = info;
    if (
      !info.implemented.includes("read") ||
      !config.enabled ||
      !config.capabilities.includes("read")
    )
      return { outcome: "off", ...total };
    let state = (await this.#load(id)) ?? this.#fresh(id);
    if (state.clearing) {
      await this.#items.clear(id);
      await this.#listings.delete(id);
      state = await this.#save(this.#fresh(id));
    }
    const retryAt = this.#waitsUntil(state, now);
    if (retryAt !== null) return { outcome: "waiting", ...total, retryAt };
    try {
      while (total.pages < this.#maxPages) {
        if (signal.aborted) return { outcome: "stopped", ...total };
        let page: FetchPage;
        try {
          page = await this.#host.read(id, state.cursor, { signal });
        } catch (err) {
          if (signal.aborted) return { outcome: "stopped", ...total };
          throw err;
        }
        const counts = await this.#items.store(id, page.items);
        total.pages++;
        total.added += counts.added;
        total.changed += counts.changed;
        total.removed += counts.removed;
        // Before the cursor: a page read again after a cut sweeps what it would have.
        total.removed += await this.#list(id, page);
        // Without a cursor the next page would be the first one again. With the same
        // one it would be this page again, as long as anything asks.
        const stuck = page.more && page.next !== null && page.next === state.cursor;
        if (stuck)
          this.#report(new Error(`connector ${id} said there was more but kept its cursor`));
        const more = page.more && page.next !== null && !stuck;
        const at = this.#now();
        state = await this.#save({
          ...state,
          cursor: page.next,
          more,
          last_ok_at: at,
          failures: 0,
          error: null,
          updated_at: at,
        });
        if (!more) return { outcome: "ok", ...total };
      }
      return { outcome: "more", ...total };
    } catch (err) {
      const failed = this.#failed(state, err);
      this.#states.set(id, failed);
      await this.#save(failed).catch((e: unknown) => this.#report(e));
      // The source's own failures are in the state. What is left is a fault here, like a full disk.
      if (!(ConnectorFailure.is(err) || err instanceof ConnectorError)) this.#report(err);
      return { outcome: "failed", ...total, retryAt: failed.error?.retry_at ?? this.#now() };
    }
  }

  /**
   * Notes what the page's listings named, and at a listing's last page deletes
   * what it did not. Returns how many items went.
   */
  async #list(id: string, page: FetchPage): Promise<number> {
    const listings = page.listings ?? [];
    if (listings.length === 0) return 0;
    const known = await this.#loadListings(id);
    const entries = new Map((known?.listings ?? []).map((e) => [e.prefix, e]));
    let removed = 0;
    let changed = false;
    for (const listing of listings) {
      const { prefix, mark } = listing;
      let entry: ListingEntry | undefined = entries.get(prefix);
      if (entry?.mark === mark && entry.ended) continue;
      if (entry?.mark !== mark) {
        // Without its first page, what the listing named before is not known.
        if (!listing.first) continue;
        entry = {
          prefix,
          mark,
          ...(listing.from === undefined ? {} : { from: listing.from }),
          ...(listing.to === undefined ? {} : { to: listing.to }),
          ended: false,
          seen: [],
        };
      }
      const seen = new Set(entry.seen);
      for (const item of page.items) {
        if (item.source_id.startsWith(prefix)) seen.add(seenKey(item.source_id));
      }
      if (listing.last) {
        // Another listing's, under a longer prefix: that one decides about them.
        const spare = [...entries.keys()].filter((p) => p !== prefix && p.startsWith(prefix));
        removed += await this.#items.sweep(id, {
          prefix,
          seen,
          spare,
          from: entry.from,
          to: entry.to,
        });
        entries.set(prefix, { ...entry, ended: true, seen: [] });
      } else {
        entries.set(prefix, { ...entry, seen: [...seen] });
      }
      changed = true;
    }
    if (changed) {
      const now = this.#now();
      await this.#listings.put(id, {
        id,
        workspace_id: this.#host.workspaceId,
        created_at: known?.created_at ?? now,
        updated_at: now,
        source: id,
        listings: [...entries.values()],
      });
    }
    return removed;
  }

  /** Undefined when unreadable: listings under way then delete nothing. */
  async #loadListings(id: string): Promise<Listings | undefined> {
    try {
      const known = await this.#listings.get(id);
      if (known === undefined || known.workspace_id === this.#host.workspaceId) return known;
      this.#report(new Error(`listings of ${id} belong to another workspace`));
    } catch (err) {
      if (!(err instanceof CorruptRecordError)) throw err;
      this.#report(err);
    }
    return undefined;
  }

  #failed(state: SyncState, err: unknown): SyncState {
    const now = this.#clock.now();
    const failures = state.failures + 1;
    const kind = ConnectorFailure.is(err) ? err.status : "error";
    const asked = (ConnectorFailure.is(err) ? err.retryAfterMs : undefined) ?? 0;
    // Nothing gets better by itself after a refusal, so that is asked rarely.
    const most =
      kind === "unauthorized"
        ? LONGEST_BACKOFF_MS
        : Math.min(LONGEST_BACKOFF_MS, FIRST_WAIT_MS * 2 ** Math.min(failures - 1, 20));
    const backoff = most / 2 + this.#random() * (most / 2);
    const wait = Math.min(LONGEST_WAIT_MS, Math.max(asked, backoff));
    const message = err instanceof Error ? err.message || err.name : String(err);
    return {
      ...state,
      failures,
      error: {
        kind,
        message: message.slice(0, MAX_ERROR_CHARS),
        at: iso(now),
        retry_at: iso(Math.ceil(now + wait)),
      },
      updated_at: iso(now),
    };
  }

  #waitsUntil(state: SyncState, now: boolean): string | null {
    if (state.error === null || (now && state.error.kind !== "rate_limited")) return null;
    const left = Date.parse(state.error.retry_at) - this.#clock.now();
    // Longer than any wait: the clock was set back since.
    return left > 0 && left <= LONGEST_WAIT_MS ? state.error.retry_at : null;
  }

  async #load(id: string): Promise<SyncState | undefined> {
    const known = this.#states.get(id);
    if (known) return known;
    try {
      const state = await this.#store.get(id);
      if (state === undefined || state.workspace_id === this.#host.workspaceId) return state;
      this.#report(new Error(`sync state of ${id} belongs to another workspace`));
    } catch (err) {
      if (!(err instanceof CorruptRecordError)) throw err;
      this.#report(err);
    }
    // Reading from the start again only costs time.
    return undefined;
  }

  async #save(state: SyncState): Promise<SyncState> {
    const saved = await this.#store.put(state.id, state);
    this.#states.set(state.id, saved);
    return saved;
  }

  #fresh(id: string): SyncState {
    const now = this.#now();
    return {
      id,
      workspace_id: this.#host.workspaceId,
      created_at: now,
      updated_at: now,
      source: id,
      cursor: null,
      more: false,
      last_ok_at: null,
      failures: 0,
      error: null,
    };
  }

  #now(): string {
    return iso(this.#clock.now());
  }

  #report(err: unknown): void {
    try {
      this.#onError(err);
    } catch {
      // A throwing reporter must not break a sync.
    }
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}
