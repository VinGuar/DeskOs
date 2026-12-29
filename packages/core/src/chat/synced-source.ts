import MiniSearch from "minisearch";
import { type Clock, systemClock } from "../clock.ts";
import {
  CONNECTOR_ID_PATTERN,
  DESCRIBED_KINDS,
  type DescribedKind,
  type ItemDescription,
  type RawItem,
} from "../connectors/connector.ts";
import type { SyncedItem, SyncedItemStore } from "../connectors/synced-items.ts";
import {
  type ChatContextSource,
  type ContextItem,
  type ContextQuery,
  type ContextTarget,
  foldWord,
  type ReplyTarget,
} from "./context.ts";

/**
 * What the workspace's connectors brought in, for Ask (F13, M4-T09). Each
 * connector says what its items are in words (`Connector.describe`, checked
 * by `ConnectorHost.describe`); this source keeps a word index per connector
 * and follows the store's changes, so a question reads only the items it
 * sends. Ids are `<connector id>/<source id>`. Design: DECISIONS.md "Ask
 * reads what connectors brought in (M4-T09)".
 */

/** What this source needs of `ConnectorHost`. */
export interface ItemDescriber {
  describing(): readonly { id: string; provider: string }[];
  describe(connectorId: string, item: RawItem): ItemDescription | null;
}

/** An item as the item view shows it. */
export interface DescribedItem extends ItemDescription {
  id: string;
  connector: string;
  provider: string;
  occurred_at?: string;
}

/** Background items when nothing else would be sent: what is coming up and what just came in. */
const RECENT_ITEMS = 10;
const EVENTS_BEHIND_MS = 2 * 3600_000;
const EVENTS_AHEAD_MS = 36 * 3600_000;
const ARRIVED_MS = 24 * 3600_000;

interface Doc {
  id: string;
  title: string;
  text: string;
  where: string;
}

interface Known {
  kind: DescribedKind;
  /** When it happened, epoch ms. */
  at: number | undefined;
}

class ConnectorIndex {
  readonly search = new MiniSearch<Doc>({
    fields: ["title", "text", "where"],
    storeFields: [],
    processTerm: (term) => foldWord(term) || null,
    searchOptions: { boost: { title: 2 }, prefix: true, fuzzy: 0.2 },
    autoVacuum: true,
  });
  readonly known = new Map<string, Known>();
  /** What must be read again before the next search. */
  dirty: Set<string> | "all" = "all";
  /** The last catch-up; the next waits for it. */
  busy: Promise<void> = Promise.resolve();

  readonly provider: string;

  constructor(provider: string) {
    this.provider = provider;
  }
}

export class SyncedContextSource implements ChatContextSource {
  readonly label = "Connected sources";
  readonly kinds = DESCRIBED_KINDS;
  readonly #items: SyncedItemStore;
  readonly #host: ItemDescriber;
  readonly #clock: Clock;
  readonly #indexes = new Map<string, ConnectorIndex>();
  readonly #stop: () => void;

  constructor(opts: { items: SyncedItemStore; host: ItemDescriber; clock?: Clock }) {
    this.#items = opts.items;
    this.#host = opts.host;
    this.#clock = opts.clock ?? systemClock;
    this.#stop = this.#items.subscribe((connectorId, sourceIds) => {
      const index = this.#indexes.get(connectorId);
      if (!index) return;
      if (sourceIds === null || index.dirty === "all") index.dirty = "all";
      else for (const id of sourceIds) index.dirty.add(id);
    });
  }

  /** Stops following the store. */
  close(): void {
    this.#stop();
    this.#indexes.clear();
  }

  async search(q: ContextQuery, signal: AbortSignal): Promise<ContextItem[]> {
    const connectors = this.#connectors();
    const indexes = await Promise.all(
      connectors.map(async (c) => ({ id: c.id, index: await this.#ready(c.id, c.provider) })),
    );

    const matches: { connector: string; sourceId: string; score: number }[] = [];
    if (q.terms.length > 0) {
      for (const { id, index } of indexes) {
        for (const hit of index.search.search(q.terms.join(" "))) {
          matches.push({ connector: id, sourceId: String(hit.id), score: hit.score });
        }
      }
    }
    matches.sort((a, b) => b.score - a.score);
    const chosen = matches.slice(0, q.limit);
    const best = chosen[0]?.score ?? 0;

    const now = this.#clock.now();
    const taken = new Set(chosen.map((m) => `${m.connector}/${m.sourceId}`));
    const recent: { connector: string; sourceId: string; distance: number }[] = [];
    for (const { id, index } of indexes) {
      for (const [sourceId, { kind, at }] of index.known) {
        if (at === undefined || taken.has(`${id}/${sourceId}`)) continue;
        const coming =
          kind === "event" && at >= now - EVENTS_BEHIND_MS && at <= now + EVENTS_AHEAD_MS;
        const arrived =
          (kind === "message" || kind === "email") && at >= now - ARRIVED_MS && at <= now;
        if (coming || arrived)
          recent.push({ connector: id, sourceId, distance: Math.abs(at - now) });
      }
    }
    recent.sort((a, b) => a.distance - b.distance);
    const background = recent.slice(0, Math.min(RECENT_ITEMS, q.limit));

    const out: ContextItem[] = [];
    const add = async (
      connector: string,
      sourceId: string,
      relevance: ContextItem["relevance"],
      score: number,
    ): Promise<void> => {
      const found = await this.#describe(connector, sourceId);
      if (!found) return;
      out.push({
        kind: found.description.kind,
        id: `${connector}/${sourceId}`,
        title: found.description.title,
        text: found.description.text,
        relevance,
        score,
      });
    };
    for (const m of chosen) {
      if (signal.aborted) return out;
      await add(
        m.connector,
        m.sourceId,
        "match",
        best > 0 ? 0.5 + 0.5 * Math.min(1, m.score / best) : 0.5,
      );
    }
    for (const [i, r] of background.entries()) {
      if (signal.aborted) return out;
      // Below every match; the nearest in time first.
      await add(r.connector, r.sourceId, "recent", 0.45 - (0.3 * i) / background.length);
    }
    return out;
  }

  async resolve(kind: string, id: string): Promise<ContextTarget | null> {
    const found = await this.#find(kind, id);
    return found ? { kind, id, title: found.description.title, view: "item" } : null;
  }

  async replyTarget(kind: string, id: string): Promise<ReplyTarget | null> {
    const found = await this.#find(kind, id);
    const reply = found?.description.reply;
    return found && reply
      ? { connector: found.connector, type: reply.type, target: reply.target }
      : null;
  }

  /** An item for the item view, or null when it is gone or not to be read. */
  async open(id: string): Promise<DescribedItem | null> {
    const parts = splitId(id);
    if (!parts) return null;
    const found = await this.#describe(parts.connector, parts.sourceId);
    if (!found) return null;
    const { reply: _reply, ...description } = found.description;
    return {
      ...description,
      id,
      connector: parts.connector,
      provider: found.provider,
      ...(found.item.occurred_at === undefined ? {} : { occurred_at: found.item.occurred_at }),
    };
  }

  #connectors(): readonly { id: string; provider: string }[] {
    const connectors = this.#host.describing();
    const ids = new Set(connectors.map((c) => c.id));
    for (const id of this.#indexes.keys()) if (!ids.has(id)) this.#indexes.delete(id);
    return connectors;
  }

  async #find(
    kind: string,
    id: string,
  ): Promise<{ connector: string; description: ItemDescription } | null> {
    const parts = splitId(id);
    if (!parts) return null;
    const found = await this.#describe(parts.connector, parts.sourceId);
    if (!found || found.description.kind !== kind) return null;
    return { connector: parts.connector, description: found.description };
  }

  /** Read fresh: the index may lag a change by one question, what is sent never does. */
  async #describe(
    connector: string,
    sourceId: string,
  ): Promise<{ item: SyncedItem; description: ItemDescription; provider: string } | null> {
    const c = this.#host.describing().find((x) => x.id === connector);
    if (!c) return null;
    const item = await this.#items.get(connector, sourceId);
    if (!item) return null;
    const description = this.#host.describe(connector, item);
    return description ? { item, description, provider: c.provider } : null;
  }

  async #ready(connector: string, provider: string): Promise<ConnectorIndex> {
    let index = this.#indexes.get(connector);
    if (!index || index.provider !== provider) {
      index = new ConnectorIndex(provider);
      this.#indexes.set(connector, index);
    }
    const current = index;
    current.busy = current.busy.catch(() => {}).then(() => this.#catchUp(connector, current));
    await current.busy;
    return current;
  }

  async #catchUp(connector: string, index: ConnectorIndex): Promise<void> {
    const dirty = index.dirty;
    if (dirty !== "all" && dirty.size === 0) return;
    index.dirty = new Set();
    try {
      if (dirty === "all") {
        const items = await this.#items.list(connector);
        index.search.removeAll();
        index.known.clear();
        for (const item of items) this.#put(connector, index, item.source_id, item);
      } else {
        for (const sourceId of dirty) {
          this.#put(connector, index, sourceId, await this.#items.get(connector, sourceId));
        }
      }
    } catch (err) {
      // Read it all again next time, with whatever changed meanwhile.
      index.dirty = "all";
      throw err;
    }
  }

  #put(
    connector: string,
    index: ConnectorIndex,
    sourceId: string,
    item: RawItem | undefined,
  ): void {
    if (index.known.delete(sourceId)) index.search.discard(sourceId);
    if (!item) return;
    const description = this.#host.describe(connector, item);
    if (!description) return;
    index.search.add({
      id: sourceId,
      title: description.title,
      text: description.text,
      where: index.provider,
    });
    const at = item.occurred_at === undefined ? Number.NaN : Date.parse(item.occurred_at);
    index.known.set(sourceId, {
      kind: description.kind,
      at: Number.isFinite(at) ? at : undefined,
    });
  }
}

function splitId(id: string): { connector: string; sourceId: string } | null {
  const slash = id.indexOf("/");
  if (slash <= 0) return null;
  const connector = id.slice(0, slash);
  const sourceId = id.slice(slash + 1);
  if (!CONNECTOR_ID_PATTERN.test(connector) || sourceId.length === 0) return null;
  return { connector, sourceId };
}
