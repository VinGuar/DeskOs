import type { SyncedItem, SyncedItemStore, SyncedItemsListener } from "./synced-items.ts";

/**
 * What a workspace's connectors brought in, to look at only: how packs read
 * it. A connector that is gone or has reading off gives nothing, also when
 * its items are still on disk. Everything in an item came from outside and is
 * untrusted. Design: DECISIONS.md "Connected items for packs (M5-T01, part 2b)".
 */
export interface ConnectedItems {
  readonly workspaceId: string;
  /** Ids of the connectors of this kind that may be read. */
  connectors(kind: string): readonly string[];
  /** Everything a connector brought in, in no useful order. Reads every file: keep what you need. */
  list(connectorId: string): Promise<SyncedItem[]>;
  get(connectorId: string, sourceId: string): Promise<SyncedItem | undefined>;
  /** Hears of every change. Returns the way to stop. */
  subscribe(listener: SyncedItemsListener): () => void;
}

export function connectedItems(
  items: SyncedItemStore,
  /** `ConnectorHost`, or what stands in for it. */
  host: { describing(): readonly { id: string; kind: string }[] },
): ConnectedItems {
  const readable = (id: string) => host.describing().some((c) => c.id === id);
  return Object.freeze({
    workspaceId: items.workspaceId,
    connectors: (kind: string) =>
      host
        .describing()
        .filter((c) => c.kind === kind)
        .map((c) => c.id),
    list: async (id: string) => (readable(id) ? items.list(id) : []),
    get: async (id: string, sourceId: string) =>
      readable(id) ? items.get(id, sourceId) : undefined,
    subscribe: (listener: SyncedItemsListener) => items.subscribe(listener),
  });
}
