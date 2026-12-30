import MiniSearch from "minisearch";
import { type Clock, systemClock } from "../clock.ts";
import {
  CONNECTOR_ID_PATTERN,
  DESCRIBED_KINDS,
  type DescribedKind,
  type ItemDescription,
  type RawItem,
} from "../connectors/connector.ts";
import { record, text } from "../connectors/describe.ts";
import type { SyncedItem, SyncedItemStore } from "../connectors/synced-items.ts";
import { type References, textHasLink, tidyLink } from "../context/references.ts";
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

/** An item that has to do with something, as `related` finds it. */
export interface RelatedItem {
  /** `<connector id>/<source id>`. */
  id: string;
  kind: DescribedKind;
  title: string;
  /** Named by id or address, or in a conversation where one is. Otherwise only the words fit. */
  linked: boolean;
  /** When it happened, epoch ms. */
  at?: number;
  /** The same for every message of one conversation. */
  thread?: string;
  /** Events: a moment, or a date for a whole day. */
  starts?: string;
  ends?: string;
}

/** Items read to see whether they hold an address, per connector and address. */
const LINK_CANDIDATES = 50;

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
  title: string;
  /** When it happened, epoch ms. */
  at: number | undefined;
  /** Its own address, tidied. */
  link: string | undefined;
  /** Messages and mail: the conversation, within the connector. */
  thread: string | undefined;
  starts: string | undefined;
  ends: string | undefined;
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

  /**
   * Items of these kinds that have to do with something: those it names by id
   * or address, those that hold an address it names, those with every word of
   * its title, and the rest of their conversations. In no useful order.
   */
  async related(
    refs: Omit<References, "notes">,
    kinds: readonly DescribedKind[],
    signal: AbortSignal,
  ): Promise<RelatedItem[]> {
    const out: RelatedItem[] = [];
    for (const { id: connector, provider } of this.#connectors()) {
      const index = await this.#ready(connector, provider);
      if (signal.aborted) return out;
      /** Source id to whether it is linked. */
      const found = new Map<string, boolean>();
      const wanted = (sourceId: string): boolean => {
        const known = index.known.get(sourceId);
        return known !== undefined && kinds.includes(known.kind);
      };

      const words = refs.words.join(" ");
      if (words !== "") {
        for (const sourceId of allWords(index, words)) {
          if (wanted(sourceId)) found.set(sourceId, false);
        }
      }
      for (const id of refs.ids) {
        const parts = splitId(id);
        if (parts?.connector === connector && wanted(parts.sourceId))
          found.set(parts.sourceId, true);
      }
      if (refs.links.length > 0) {
        for (const [sourceId, { link }] of index.known) {
          if (link !== undefined && refs.links.includes(link) && wanted(sourceId))
            found.set(sourceId, true);
        }
      }
      for (const link of refs.links) {
        const candidates = allWords(index, link.slice("https://".length), true)
          .filter((sourceId) => wanted(sourceId) && found.get(sourceId) !== true)
          .sort((a, b) => (index.known.get(b)?.at ?? 0) - (index.known.get(a)?.at ?? 0))
          .slice(0, LINK_CANDIDATES);
        for (const sourceId of candidates) {
          if (signal.aborted) return out;
          const read = await this.#describe(connector, sourceId);
          if (read && textHasLink(read.description.text, link)) found.set(sourceId, true);
        }
      }

      const threads = new Map<string, boolean>();
      for (const [sourceId, linked] of found) {
        const thread = index.known.get(sourceId)?.thread;
        if (thread !== undefined) threads.set(thread, linked || threads.get(thread) === true);
      }
      if (threads.size > 0) {
        for (const [sourceId, { thread }] of index.known) {
          const linked = thread === undefined ? undefined : threads.get(thread);
          if (linked !== undefined && wanted(sourceId)) found.set(sourceId, linked);
        }
      }

      for (const [sourceId, linked] of found) {
        const known = index.known.get(sourceId);
        // Gone while the candidates were read.
        if (!known) continue;
        const { kind, title, at, thread, starts, ends } = known;
        out.push({
          id: `${connector}/${sourceId}`,
          kind,
          title,
          linked,
          ...(at === undefined ? {} : { at }),
          ...(thread === undefined ? {} : { thread: `${connector}/${thread}` }),
          ...(starts === undefined ? {} : { starts }),
          ...(ends === undefined ? {} : { ends }),
        });
      }
    }
    return out;
  }

  /** Hears of every change to what the connectors brought in. Returns the way to stop. */
  watch(changed: () => void): () => void {
    return this.#items.subscribe(() => changed());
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
      title: description.title,
      at: Number.isFinite(at) ? at : undefined,
      link: description.link === undefined ? undefined : (tidyLink(description.link) ?? undefined),
      ...placeOf(description.kind, item),
    });
  }
}

/** Which conversation an item is in, or when an event is, from the shapes the connectors share. */
function placeOf(kind: DescribedKind, item: RawItem): Pick<Known, "thread" | "starts" | "ends"> {
  const data = record(item.data);
  const none = { thread: undefined, starts: undefined, ends: undefined };
  if (kind === "message" || kind === "email") {
    // The message that starts a chat thread has no `thread_id`: its own id is the thread's.
    return { ...none, thread: text(data?.thread_id) ?? text(data?.id) };
  }
  if (kind !== "event") return none;
  const end = record(data?.end);
  const endsAt = text(end?.dateTime);
  return {
    ...none,
    starts: item.occurred_at ?? text(record(data?.start)?.date),
    // Some calendars give a time without its offset: not a moment.
    ends: endsAt && /(?:Z|[+-]\d{2}:\d{2})$/i.test(endsAt) ? endsAt : text(end?.date),
  };
}

/** Source ids of items with all of these words, whole ones, or with `prefix` their beginnings too. */
function allWords(index: ConnectorIndex, words: string, prefix = false): string[] {
  return index.search
    .search(words, { fields: ["title", "text"], combineWith: "AND", fuzzy: false, prefix })
    .map((hit) => String(hit.id));
}

function splitId(id: string): { connector: string; sourceId: string } | null {
  const slash = id.indexOf("/");
  if (slash <= 0) return null;
  const connector = id.slice(0, slash);
  const sourceId = id.slice(slash + 1);
  if (!CONNECTOR_ID_PATTERN.test(connector) || sourceId.length === 0) return null;
  return { connector, sourceId };
}
