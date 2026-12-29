import {
  type Clock,
  type Connector,
  cutText,
  describeDocument,
  type FetchPage,
  type HealthReport,
  type ItemDescription,
  type RawItem,
  SnapshotStore,
  systemClock,
} from "@deskos/core";
import { z } from "zod";
import type { McpClient } from "./client.ts";
import {
  goneItem,
  isResourceId,
  printOf,
  resourceContents,
  resourceId,
  resourceItem,
  resultId,
  resultItem,
  type ToolCall,
  toolContents,
  unasked,
} from "./document.ts";
import { type Endpoint, endpoints } from "./endpoints.ts";
import { McpFailure, McpServerEnded } from "./failure.ts";
import type { Page, Resource } from "./schemas.ts";

/** Of resources that are followed. Each is read in every round. */
const MAX_RESOURCES = 1000;
/** Of a listing. Also ends one that goes in circles. */
const MAX_PAGES = 100;
/** Documents out of sight of a cut listing are remembered up to here. */
const MAX_KEPT = 5000;
/** Per call: a document can hold 100,000 characters. */
const MAX_ITEMS = 100;
/** A call starts on nothing further after this long. The host allows 60 s. */
const ENOUGH_MS = 15_000;
/** For one resource or tool. Well under what the host allows, so a stuck one can be passed over. */
const READ_MS = 20_000;
const MAX_NAMED = 3;

export interface McpBridgeConnectorOptions {
  id: string;
  /** It calls only the tools it was made with, so those of `calls` must be among them. */
  client: McpClient;
  /** The tools whose results are followed. */
  calls?: readonly ToolCall[];
  /** A folder of this connector's own, for what it remembers between calls. */
  stateDir: string;
  clock?: Clock;
  /** For tests. */
  maxResources?: number;
}

const cursorSchema = z.object({
  v: z.literal(1),
  /** The snapshot of what was handed over so far. */
  seen: z.string().regex(/^[0-9a-f]{32}$/),
});

/** Source id, fingerprint ("" when it was never read), and whether this round is done with it. */
const snapshotSchema = z.object({
  v: z.literal(1),
  documents: z.array(z.tuple([z.string(), z.string(), z.boolean()])),
});

interface Known {
  readonly print: string;
  readonly done: boolean;
}

/** Something to read: a resource or a tool's result. */
interface Source {
  readonly id: string;
  read(signal: AbortSignal): Promise<RawItem>;
}

/**
 * What an MCP server on this machine holds, as documents: its resources, and
 * the results of the tools the owner listed. The protocol cannot say what
 * changed, so a round reads everything and compares it with fingerprints of
 * what was handed over before. A round may take several calls. Design:
 * DECISIONS.md "MCP bridge: the connector (M4-T05, part 2)".
 */
export class McpBridgeConnector implements Connector {
  readonly id: string;
  readonly kind = "docs";
  readonly provider = "mcp";
  readonly capabilities = ["read"] as const;
  readonly #client: McpClient;
  readonly #calls: readonly ToolCall[];
  readonly #snapshots: SnapshotStore<typeof snapshotSchema>;
  readonly #clock: Clock;
  readonly #maxResources: number;
  /** What could not be read, until it can be or is gone. */
  readonly #failed = new Set<string>();
  /** The last listing was cut. */
  #full = false;

  constructor(opts: McpBridgeConnectorOptions) {
    this.id = opts.id;
    this.#client = opts.client;
    this.#calls = opts.calls ?? [];
    this.#snapshots = new SnapshotStore(opts.stateDir, snapshotSchema);
    this.#clock = opts.clock ?? systemClock;
    this.#maxResources = opts.maxResources ?? MAX_RESOURCES;
  }

  /** Failures are thrown: the host turns them into a status. */
  /** An item in words, for Ask (F13). */
  describe(item: RawItem): ItemDescription | null {
    return item.kind === "docs.document"
      ? describeDocument(item, { provider: "MCP server" })
      : null;
  }

  async health(signal: AbortSignal): Promise<HealthReport> {
    const offers = await this.#client.offers(signal);
    const missing = this.#calls.length > 0 ? await this.#missingTools(offers.tools, signal) : [];
    const notes = [
      !offers.resources &&
        this.#calls.length === 0 &&
        "the MCP server has no resources, and no tools are listed for it",
      // The owner's own words, not the server's.
      missing.length > 0 && `tools the MCP server does not have: ${named(missing)}`,
      this.#full &&
        `the MCP server has too much: only ${this.#maxResources} resources are followed`,
      this.#failed.size > 0 && `resources or tools that could not be read: ${this.#failed.size}`,
    ].filter((note) => note !== false);
    return notes.length === 0
      ? { status: "ok" }
      : { status: "degraded", message: notes.join("; ") };
  }

  async fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    const seen = decodeCursor(raw);
    const loaded = seen === null ? null : await this.#snapshots.load(seen);
    // Without its snapshot a cursor says nothing. Starting over repeats documents, which ingestion allows.
    const known = new Map<string, Known>(
      loaded?.documents.map(([id, print, done]) => [id, { print, done }]),
    );
    const started = this.#clock.now();
    const { sources, isCut } = await this.#sources(signal);
    const items: RawItem[] = [];
    const isFull = () => items.length >= MAX_ITEMS;

    const missing = [...known.keys()].filter((id) => !sources.has(id));
    // A cut listing says nothing about what it does not show.
    const unseen = isCut ? missing.filter(isResourceId) : [];
    for (const id of unseen.slice(MAX_KEPT)) known.delete(id);
    const gone = isCut ? missing.filter((id) => !isResourceId(id)) : missing;
    while (gone.length > 0 && !isFull()) {
      const id = gone.shift() as string;
      if (known.get(id)?.print !== "") items.push(goneItem(id));
      known.delete(id);
    }
    let hasEnded = false;
    let reads = 0;
    for (const source of this.#waiting(known, sources)) {
      // One read at least, or a slow listing would keep the round where it is.
      const isLate = reads > 0 && this.#clock.now() - started >= ENOUGH_MS;
      if (isFull() || isLate || hasEnded) break;
      reads++;
      const before = known.get(source.id)?.print ?? "";
      let print = before;
      try {
        const item = await source.read(signal);
        this.#failed.delete(source.id);
        print = printOf(item);
        if (print !== before) items.push(item);
      } catch (err) {
        signal.throwIfAborted();
        if (!(err instanceof McpFailure)) throw err;
        // It holds nothing else up, and what was read of it before stays.
        this.#failed.add(source.id);
        hasEnded = err instanceof McpServerEnded;
      }
      known.set(source.id, { print, done: true });
    }
    signal.throwIfAborted();

    const isRoundOver = gone.length === 0 && this.#waiting(known, sources).length === 0;
    const documents = [...known]
      .map(([id, k]): [string, string, boolean] => [id, k.print, k.done && !isRoundOver])
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const next = await this.#snapshots.save({ v: 1, documents }, loaded === null ? null : seen);
    return {
      items,
      next: JSON.stringify({ v: 1, seen: next }),
      // After a breakdown the rest waits for the next sync, or a broken server would be started over and over.
      more: !isRoundOver && !hasEnded,
    };
  }

  /** Everything there is to read now, by source id. Starts the server, so one that is down throws. */
  async #sources(
    signal: AbortSignal,
  ): Promise<{ sources: ReadonlyMap<string, Source>; isCut: boolean }> {
    const offers = await this.#client.offers(signal);
    const sources = new Map<string, Source>();
    for (const call of this.#calls) {
      const id = resultId(call);
      sources.set(id, { id, read: (s) => this.#call(call, s) });
    }
    this.#full = false;
    if (offers.resources) {
      const { found, isCut } = await this.#list(endpoints.resources, this.#maxResources, signal);
      this.#full = isCut;
      for (const resource of found) {
        const id = resourceId(resource.uri);
        sources.set(id, { id, read: (s) => this.#resource(resource, s) });
      }
    }
    for (const id of this.#failed) if (!sources.has(id)) this.#failed.delete(id);
    return { sources, isCut: this.#full };
  }

  /** What this round has yet to read. What failed before comes last. */
  #waiting(known: ReadonlyMap<string, Known>, sources: ReadonlyMap<string, Source>): Source[] {
    const late = (s: Source) => (this.#failed.has(s.id) ? 1 : 0);
    return [...sources.values()]
      .filter((s) => !known.get(s.id)?.done)
      .sort((a, b) => late(a) - late(b));
  }

  async #resource(resource: Resource, signal: AbortSignal): Promise<RawItem> {
    const contents =
      unasked(resource) ??
      resourceContents(
        await this.#client.get(endpoints.resource(resource.uri), signal, { timeoutMs: READ_MS }),
      );
    return resourceItem(resource, contents);
  }

  async #call(call: ToolCall, signal: AbortSignal): Promise<RawItem> {
    const endpoint = endpoints.call(call.tool, call.args);
    const result = await this.#client.get(endpoint, signal, { timeoutMs: READ_MS });
    if (result.isError) throw new McpFailure("the MCP tool says it failed");
    return resultItem(call, toolContents(result));
  }

  async #missingTools(hasTools: boolean, signal: AbortSignal): Promise<string[]> {
    const wanted = [...new Set(this.#calls.map((call) => call.tool))];
    if (!hasTools) return wanted;
    const { found, isCut } = await this.#list(endpoints.tools, Number.POSITIVE_INFINITY, signal);
    const names = new Set(found.map((tool) => tool.name));
    return isCut ? [] : wanted.filter((name) => !names.has(name));
  }

  async #list<T>(
    page: (cursor: string | null) => Endpoint<Page<T>>,
    max: number,
    signal: AbortSignal,
  ): Promise<{ found: T[]; isCut: boolean }> {
    const found: T[] = [];
    let next: string | null = null;
    for (let i = 0; i < MAX_PAGES; i++) {
      const got: Page<T> = await this.#client.get(page(next), signal);
      found.push(...got.items);
      next = got.next;
      if (found.length > max) return { found: found.slice(0, max), isCut: true };
      if (next === null) return { found, isCut: false };
    }
    return { found, isCut: true };
  }
}

function named(tools: readonly string[]): string {
  const names = tools.slice(0, MAX_NAMED).map((name) => cutText(name, 80));
  const rest = tools.length - names.length;
  return `${names.join(", ")}${rest > 0 ? `, and ${rest} more` : ""}`;
}

function decodeCursor(text: string | null): string | null {
  if (text === null) return null;
  try {
    return cursorSchema.safeParse(JSON.parse(text)).data?.seen ?? null;
  } catch {
    return null;
  }
}
