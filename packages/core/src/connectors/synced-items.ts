import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.ts";
import { operationalShape } from "../entities/jobs.ts";
import { CorruptRecordError, JsonStore } from "../storage/json-store.ts";
import { canonicalJson } from "../util/canonical-json.ts";
import { CONNECTOR_ID_PATTERN, type RawItem, rawItemSchema } from "./connector.ts";

/** Files read or written at once. */
const PARALLEL = 8;

/** One item as the source last gave it. `data` is untrusted third-party content (SPEC 9.4). */
export const syncedItemSchema = z.looseObject({
  ...operationalShape,
  ...rawItemSchema.shape,
  /** When the `raw` keys of `data` were deleted. The source handing the item over again restores them. */
  purged_at: z.iso.datetime({ offset: true }).optional(),
});
export type SyncedItem = z.output<typeof syncedItemSchema>;

export interface StoredCounts {
  readonly added: number;
  readonly changed: number;
  readonly unchanged: number;
  readonly removed: number;
}

/**
 * True for an item that only says the source no longer has it: `status`
 * "deleted", or "cancelled" for a calendar event. Other kinds can have a
 * "cancelled" of their own that is worth keeping.
 */
export function isRemoval(item: Pick<RawItem, "kind" | "data">): boolean {
  if (typeof item.data !== "object" || item.data === null) return false;
  const status = (item.data as { status?: unknown }).status;
  return status === "deleted" || (status === "cancelled" && item.kind === "calendar.event");
}

/**
 * Called after items of a connector changed: added, changed, removed, or
 * purged, by source id. Null: all of them may have (the connector's items
 * were cleared).
 */
export type SyncedItemsListener = (
  connectorId: string,
  sourceIds: readonly string[] | null,
) => void;

export interface SyncedItemStoreOptions {
  /** The workspace's `.deskos` folder. Records go in `synced/<connector id>/` under it. */
  internalDir: string;
  workspaceId: string;
  clock?: Clock;
  /** Records that cannot be read are left out and reported here. */
  onError?: (err: unknown) => void;
}

/**
 * What a workspace's connectors brought in, one file per item. Storing the
 * same items again changes nothing. Callers must not store to one connector
 * twice at once; `ConnectorSync` sees to that.
 */
export class SyncedItemStore {
  readonly workspaceId: string;
  readonly #root: string;
  readonly #clock: Clock;
  readonly #onError: (err: unknown) => void;
  readonly #listeners = new Set<SyncedItemsListener>();

  constructor(opts: SyncedItemStoreOptions) {
    if (opts.workspaceId.length === 0) throw new Error("workspaceId is required");
    this.workspaceId = opts.workspaceId;
    this.#root = path.join(opts.internalDir, "synced");
    this.#clock = opts.clock ?? systemClock;
    this.#onError = opts.onError ?? (() => {});
  }

  /** Hears of every change made through this store. Returns the way to stop. */
  subscribe(listener: SyncedItemsListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(connectorId: string, sourceIds: readonly string[] | null): void {
    if (sourceIds !== null && sourceIds.length === 0) return;
    for (const listener of this.#listeners) {
      try {
        listener(connectorId, sourceIds);
      } catch (err) {
        this.#onError(err);
      }
    }
  }

  /** Connectors that have items here, also ones no longer configured. */
  async connectorIds(): Promise<string[]> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fsp.readdir(this.#root, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return entries
      .filter((e) => e.isDirectory() && CONNECTOR_ID_PATTERN.test(e.name))
      .map((e) => e.name)
      .sort();
  }

  /** Rejects when anything could not be stored. Storing it all again is then safe. */
  async store(connectorId: string, items: readonly RawItem[]): Promise<StoredCounts> {
    const store = this.#store(connectorId);
    // The last word on an item counts, also within one page.
    const latest = new Map(items.map((item) => [item.source_id, item]));
    const counts = { added: 0, changed: 0, unchanged: 0, removed: 0 };
    const touched: string[] = [];
    try {
      await inBatches([...latest.values()], async (item) => {
        const id = recordId(item.source_id);
        if (isRemoval(item)) {
          // Sources also name items DeskOS never saw.
          if (await store.delete(id)) {
            counts.removed++;
            touched.push(item.source_id);
          }
          return;
        }
        const before = await this.#read(store, id);
        const fresh = plain(item);
        if (before && canonicalJson(contentOf(before)) === canonicalJson(contentOf(fresh))) {
          counts.unchanged++;
          return;
        }
        const now = new Date(this.#clock.now()).toISOString();
        await store.put(id, {
          ...fresh,
          id,
          workspace_id: this.workspaceId,
          created_at: before?.created_at ?? now,
          updated_at: now,
          source: connectorId,
        });
        counts[before ? "changed" : "added"]++;
        touched.push(item.source_id);
      });
    } finally {
      this.#changed(connectorId, touched);
    }
    return counts;
  }

  async get(connectorId: string, sourceId: string): Promise<SyncedItem | undefined> {
    return this.#read(this.#store(connectorId), recordId(sourceId));
  }

  /** Everything a connector brought in, in no useful order. */
  async list(connectorId: string): Promise<SyncedItem[]> {
    const store = this.#store(connectorId);
    const out: SyncedItem[] = [];
    await inBatches(await store.ids(), async (id) => {
      const item = await this.#read(store, id);
      if (item) out.push(item);
    });
    return out;
  }

  /** How many items `list` would look at, without reading them. */
  async count(connectorId: string): Promise<number> {
    return (await this.#store(connectorId).ids()).length;
  }

  /**
   * Deletes the items under `prefix` that a complete listing did not name:
   * those whose `seenKey` is not in `seen`. Spared: items under one of
   * `spare`, and, when the listing has a bound, items outside it or without a
   * time. Returns how many went.
   */
  async sweep(
    connectorId: string,
    listing: {
      prefix: string;
      seen: ReadonlySet<string>;
      spare: readonly string[];
      from?: string | undefined;
      to?: string | undefined;
    },
  ): Promise<number> {
    const store = this.#store(connectorId);
    const from = listing.from === undefined ? null : Date.parse(listing.from);
    const to = listing.to === undefined ? null : Date.parse(listing.to);
    const covers = (item: SyncedItem): boolean => {
      const { source_id } = item;
      if (!source_id.startsWith(listing.prefix)) return false;
      if (listing.spare.some((p) => source_id.startsWith(p))) return false;
      if (from === null && to === null) return true;
      if (item.occurred_at === undefined) return false;
      const at = Date.parse(item.occurred_at);
      return (from === null || at >= from) && (to === null || at < to);
    };
    const gone: string[] = [];
    const unseen = (await store.ids()).filter((id) => !listing.seen.has(keyOf(id)));
    try {
      await inBatches(unseen, async (id) => {
        const item = await this.#read(store, id);
        if (item && covers(item) && (await store.delete(id))) gone.push(item.source_id);
      });
    } finally {
      this.#changed(connectorId, gone);
    }
    return gone.length;
  }

  /**
   * Deletes the `raw` keys of `data` from items older than `before` (epoch
   * ms): both when it happened and when it was last stored. An event to come
   * keeps its description, an old message brought in today stays readable for
   * the whole period. Returns how many items were purged.
   */
  async purge(connectorId: string, before: number): Promise<number> {
    const store = this.#store(connectorId);
    const purged: string[] = [];
    try {
      await inBatches(await store.ids(), async (id) => {
        const item = await this.#read(store, id);
        if (!item?.raw || item.purged_at !== undefined || !isRecord(item.data)) return;
        const data = { ...item.data };
        const keys = item.raw.filter((key) => Object.hasOwn(data, key));
        if (keys.length === 0) return;
        const at = Math.max(Date.parse(item.occurred_at ?? "") || 0, Date.parse(item.updated_at));
        if (at >= before) return;
        for (const key of keys) delete data[key];
        const now = new Date(this.#clock.now()).toISOString();
        await store.put(id, { ...item, data, purged_at: now });
        purged.push(item.source_id);
      });
    } finally {
      this.#changed(connectorId, purged);
    }
    return purged.length;
  }

  /** Deletes everything a connector brought in. */
  async clear(connectorId: string): Promise<void> {
    try {
      await fsp.rm(this.#store(connectorId).dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    } finally {
      this.#changed(connectorId, null);
    }
  }

  #store(connectorId: string): JsonStore<typeof syncedItemSchema> {
    // The id becomes a folder name.
    if (!CONNECTOR_ID_PATTERN.test(connectorId)) {
      throw new Error(`invalid connector id: ${JSON.stringify(connectorId)}`);
    }
    return new JsonStore(path.join(this.#root, connectorId), syncedItemSchema, {
      clock: this.#clock,
    });
  }

  /** Undefined also for a broken record or another workspace's: the next copy replaces it. */
  async #read(
    store: JsonStore<typeof syncedItemSchema>,
    id: string,
  ): Promise<SyncedItem | undefined> {
    try {
      const item = await store.get(id);
      if (item === undefined || item.workspace_id === this.workspaceId) return item;
      this.#onError(new Error(`synced item ${id} belongs to another workspace`));
    } catch (err) {
      if (!(err instanceof CorruptRecordError)) throw err;
      this.#onError(err);
    }
    return undefined;
  }
}

/** Ids at a source can hold any character and be long, so files are named by their hash. */
function recordId(sourceId: string): string {
  return createHash("sha256").update(sourceId).digest("hex");
}

/** Short enough to keep thousands of while a listing runs, long enough never to meet twice. */
const keyOf = (recordId: string): string => recordId.slice(0, 20);

/** What `sweep` takes in `seen` for an item. */
export function seenKey(sourceId: string): string {
  return keyOf(recordId(sourceId));
}

/** As it comes back from disk, so that comparing the two is fair. */
function plain(item: RawItem): RawItem {
  return rawItemSchema.parse(JSON.parse(JSON.stringify({ ...item, data: item.data ?? null })));
}

function contentOf(item: RawItem) {
  return {
    kind: item.kind,
    occurred_at: item.occurred_at ?? null,
    data: item.data,
    raw: item.raw ?? null,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Waits for what was started even when one fails, so nothing writes after the caller moved on. */
async function inBatches<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += PARALLEL) {
    const done = await Promise.allSettled(items.slice(i, i + PARALLEL).map(fn));
    const failed = done.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  }
}
