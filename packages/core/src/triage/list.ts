import { z } from "zod";
import { type Clock, systemClock } from "../clock.ts";
import type { SyncedItemStore } from "../connectors/synced-items.ts";
import { defineTopic } from "../events/bus.ts";
import { type TriageHost, type TriageItem, triageItemOf } from "./item.ts";
import { joinSources } from "./join.ts";
import { type RankedTriageItem, rankTriage } from "./rank.ts";
import { foldThreads } from "./thread.ts";

/** What waits on the owner may have changed. Read the list again. */
export const triageChangedTopic = defineTopic("triage.changed", z.object({}));

export interface TriageListOptions {
  items: SyncedItemStore;
  /** `ConnectorHost`, or what stands in for it. */
  host: TriageHost;
  /** The owner's time zone, an IANA name. Asked at every read: laptops travel. */
  zone: () => string;
  /**
   * What `read` gave last may no longer hold. Called once until the next
   * `read`, however much changes. Time passing alone does not call it.
   */
  onChange?: () => void;
  clock?: Clock;
}

interface Known {
  readonly items: Map<string, TriageItem>;
  /** Source ids to read again before the next answer. */
  dirty: Set<string> | "all";
}

/**
 * What waits on the owner in one workspace (F4), the most pressing first. Kept
 * in memory and made from the synced items, so there is nothing to migrate or
 * to clean up. Folded and ranked at every read, because invitations pass and
 * dates come closer with time.
 * Design: DECISIONS.md "The daemon keeps the list (M5-T03, part 3)".
 */
export class TriageList {
  readonly #opts: TriageListOptions;
  readonly #clock: Clock;
  readonly #connectors = new Map<string, Known>();
  readonly #stop: () => void;
  #zone: string | undefined;
  #told = false;
  #busy: Promise<unknown> = Promise.resolve();

  constructor(opts: TriageListOptions) {
    this.#opts = opts;
    this.#clock = opts.clock ?? systemClock;
    this.#stop = opts.items.subscribe((connectorId, sourceIds) => {
      const known = this.#connectors.get(connectorId);
      if (known) {
        if (sourceIds === null || known.dirty === "all") known.dirty = "all";
        else for (const id of sourceIds) known.dirty.add(id);
      }
      this.#changed();
    });
  }

  /** One was added, taken away, or set up differently: what its items give may differ. */
  connectorsChanged(): void {
    for (const known of this.#connectors.values()) known.dirty = "all";
    this.#changed();
  }

  /** Reads only what changed since the last time. */
  read(): Promise<RankedTriageItem[]> {
    const next = this.#busy.catch(() => {}).then(() => this.#read());
    this.#busy = next;
    return next;
  }

  /** Stops following the store. */
  close(): void {
    this.#stop();
    this.#connectors.clear();
  }

  async #read(): Promise<RankedTriageItem[]> {
    // Before anything is read: a change from here on may not be in the answer.
    this.#told = false;
    const zone = this.#opts.zone();
    if (zone !== this.#zone) this.#connectors.clear();
    this.#zone = zone;
    const ids = this.#readable();
    for (const id of this.#connectors.keys()) if (!ids.has(id)) this.#connectors.delete(id);
    for (const id of ids) await this.#catchUp(id, zone);
    // Asked again: one may have been turned off meanwhile.
    const still = this.#readable();
    const all = [...this.#connectors]
      .filter(([id]) => still.has(id))
      .flatMap(([, known]) => [...known.items.values()]);
    const now = new Date(this.#clock.now());
    return rankTriage(joinSources(foldThreads(all, { now })), { now, zone });
  }

  async #catchUp(id: string, zone: string): Promise<void> {
    const { items: store, host } = this.#opts;
    let known = this.#connectors.get(id);
    if (!known) {
      known = { items: new Map(), dirty: "all" };
      this.#connectors.set(id, known);
    }
    const { items, dirty } = known;
    known.dirty = new Set();
    try {
      if (dirty === "all") {
        const stored = await store.list(id);
        items.clear();
        for (const item of stored) {
          const made = triageItemOf(host, id, item, { zone });
          if (made) items.set(item.source_id, made);
        }
        return;
      }
      for (const sourceId of dirty) {
        const item = await store.get(id, sourceId);
        const made = item ? triageItemOf(host, id, item, { zone }) : null;
        if (made) items.set(sourceId, made);
        else items.delete(sourceId);
      }
    } catch (err) {
      // Read it all again next time, with whatever changed meanwhile.
      known.dirty = "all";
      throw err;
    }
  }

  #readable(): Set<string> {
    return new Set(this.#opts.host.describing().map((c) => c.id));
  }

  #changed(): void {
    if (this.#told) return;
    this.#told = true;
    this.#opts.onChange?.();
  }
}
