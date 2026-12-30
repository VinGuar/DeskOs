import { readdir } from "node:fs/promises";
import path from "node:path";
import { describeMail, triageMail } from "@deskos/connector-mail";
import {
  type Clock,
  type Connector,
  CorruptRecordError,
  cutText,
  describeChatMessage,
  type FetchPage,
  type HealthReport,
  type ItemDescription,
  JsonStore,
  KeyedLock,
  type RawItem,
  rawItemSchema,
  shortLine,
  systemClock,
  type TriageNote,
  triageChatMessage,
} from "@deskos/core";
import { z } from "zod";
import { ITEM_KINDS, type PasteInput, type PasteKind, readPaste } from "./item.ts";

const PASTES = "pastes-";

/**
 * Whether a folder holds what was pasted. Only DeskOS has that, so nothing that
 * forgets a connector may delete such a folder.
 */
export async function holdsPastes(stateDir: string): Promise<boolean> {
  try {
    return (await readdir(stateDir)).some((name) => name.startsWith(PASTES));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** Per call: an item can hold 20,000 characters. */
const MAX_ITEMS = 100;
const MAX_SNIPPET = 200;

export interface PasteConnectorOptions {
  id: string;
  kind: PasteKind;
  /** A folder of this connector's own, for what was pasted. */
  stateDir: string;
  clock?: Clock;
}

/** One paste as a list shows it. All of it but the id and the time is untrusted. */
export interface PasteSummary {
  readonly id: string;
  readonly pasted_at: string;
  readonly occurred_at?: string;
  readonly from?: string;
  readonly subject?: string;
  readonly channel?: string;
  readonly snippet: string;
}

/** The fields a summary needs, of either kind. */
const shownSchema = z.looseObject({
  from: z.object({ name: z.string().optional(), email: z.string().optional() }).optional(),
  subject: z.string().optional(),
  channel: z.string().optional(),
  text: z.string(),
});

const recordSchema = z.object({
  v: z.literal(1),
  /** Its place in the order of changes. */
  seq: z.number().int().positive(),
  pasted_at: z.iso.datetime(),
  /** Null once deleted. The record stays, so the deletion can be handed over. */
  item: rawItemSchema.extend({ data: shownSchema }).nullable(),
});

const cursorSchema = z.object({ v: z.literal(1), after: z.number().int().nonnegative() });

type ShownItem = RawItem & { readonly data: z.output<typeof shownSchema> };

interface Entry {
  readonly seq: number;
  /** Null: deleted. */
  readonly summary: PasteSummary | null;
}

/**
 * Email or chat the owner pasted, one connector per kind. The way in when a
 * service cannot be connected (SPEC section 8). Design: DECISIONS.md
 * "Paste-in for email and chat (M4-T02, part 5b-3a)".
 */
export class PasteConnector implements Connector {
  readonly id: string;
  readonly kind: PasteKind;
  readonly provider = "paste";
  readonly capabilities = ["read"] as const;
  readonly #records: JsonStore<typeof recordSchema>;
  readonly #clock: Clock;
  /** One thing at a time, so no page misses a paste that is being written. */
  readonly #lock = new KeyedLock();
  #entries: Map<string, Entry> | null = null;
  readonly #unreadable = new Set<string>();

  constructor(opts: PasteConnectorOptions) {
    this.id = opts.id;
    this.kind = opts.kind;
    this.#records = new JsonStore(path.join(opts.stateDir, `${PASTES}${opts.kind}`), recordSchema);
    this.#clock = opts.clock ?? systemClock;
  }

  /** `isNew` is false when the same was pasted before. Throws `PasteError` when it makes no item. */
  add(input: PasteInput): Promise<{ paste: PasteSummary; isNew: boolean }> {
    const read = readPaste(this.kind, input);
    return this.#run(async (entries) => {
      const { id } = read.data;
      const known = entries.get(id)?.summary;
      if (known) return { paste: known, isNew: false };
      const pasted_at = new Date(this.#clock.now()).toISOString();
      const item = { ...read, data: { ...read.data, pasted_at } };
      const paste = summarize(id, pasted_at, item);
      await this.#put(entries, id, pasted_at, item, paste);
      return { paste, isNew: true };
    });
  }

  /** The latest first. */
  list(): Promise<PasteSummary[]> {
    return this.#run(async (entries) =>
      [...entries.values()]
        .sort((a, b) => b.seq - a.seq)
        .flatMap(({ summary }) => (summary ? [summary] : [])),
    );
  }

  /** Forgets what was pasted. False: there is no such paste. */
  remove(id: string): Promise<boolean> {
    return this.#run(async (entries) => {
      const known = entries.get(id)?.summary;
      if (!known) return false;
      await this.#put(entries, id, known.pasted_at, null, null);
      return true;
    });
  }

  /** An item in words, for Ask (F13). */
  describe(item: RawItem): ItemDescription | null {
    if (item.kind === ITEM_KINDS.chat) return describeChatMessage(item, { provider: "Pasted" });
    if (item.kind === ITEM_KINDS.email) return describeMail(item, { provider: "Pasted" });
    return null;
  }

  /** What it asks of the owner, for triage (F4). */
  triage(item: RawItem): TriageNote | null {
    if (item.kind === ITEM_KINDS.chat) return triageChatMessage(item);
    if (item.kind === ITEM_KINDS.email) return triageMail(item);
    return null;
  }

  health(): Promise<HealthReport> {
    return this.#run(async (entries) => {
      if (this.#unreadable.size > 0) {
        return {
          status: "degraded",
          message: `pastes that could not be read: ${this.#unreadable.size}`,
        };
      }
      const isEmpty = [...entries.values()].every(({ summary }) => summary === null);
      return isEmpty ? { status: "ok", message: "nothing pasted yet" } : { status: "ok" };
    });
  }

  fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    return this.#run(async (entries) => {
      const said = decodeCursor(raw);
      // A place this store never reached is from an earlier one that is gone.
      let after = said > lastOf(entries) ? 0 : said;
      const changed = [...entries]
        .filter(([, { seq }]) => seq > after)
        .sort(([, a], [, b]) => a.seq - b.seq);
      const items: RawItem[] = [];
      for (const [id, { seq }] of changed.slice(0, MAX_ITEMS)) {
        signal.throwIfAborted();
        const record = await this.#read(id);
        if (record) items.push(record.item ?? this.#deleted(id));
        after = seq;
      }
      return {
        items,
        next: JSON.stringify({ v: 1, after }),
        more: changed.length > MAX_ITEMS,
      };
    });
  }

  #deleted(id: string): RawItem {
    return {
      source_id: `message:${id}`,
      kind: ITEM_KINDS[this.kind],
      data: { id, status: "deleted" },
    };
  }

  #run<T>(fn: (entries: Map<string, Entry>) => Promise<T>): Promise<T> {
    return this.#lock.run("", async () => {
      this.#entries ??= await this.#load();
      return fn(this.#entries);
    });
  }

  async #load(): Promise<Map<string, Entry>> {
    const entries = new Map<string, Entry>();
    for (const id of await this.#records.ids()) {
      const record = await this.#read(id);
      if (!record) continue;
      const { seq, pasted_at, item } = record;
      entries.set(id, { seq, summary: item && summarize(id, pasted_at, item) });
    }
    return entries;
  }

  /** Undefined when it is damaged or gone. Other failures are thrown: they may pass. */
  async #read(id: string): Promise<z.output<typeof recordSchema> | undefined> {
    try {
      return await this.#records.get(id);
    } catch (err) {
      if (!(err instanceof CorruptRecordError)) throw err;
      this.#unreadable.add(id);
      return undefined;
    }
  }

  async #put(
    entries: Map<string, Entry>,
    id: string,
    pasted_at: string,
    item: ShownItem | null,
    summary: PasteSummary | null,
  ): Promise<void> {
    // The time, so that a store that was wiped goes on after what older cursors say.
    const seq = Math.max(lastOf(entries) + 1, this.#clock.now());
    await this.#records.put(id, { v: 1, seq, pasted_at, item });
    this.#unreadable.delete(id);
    entries.set(id, { seq, summary });
  }
}

function lastOf(entries: ReadonlyMap<string, Entry>): number {
  let last = 0;
  for (const { seq } of entries.values()) last = Math.max(last, seq);
  return last;
}

function summarize(id: string, pasted_at: string, item: ShownItem): PasteSummary {
  const { from, subject, channel, text } = item.data;
  // The address too: anyone can take any name.
  const email = from?.email;
  const who = from?.name === undefined ? email : email ? `${from.name} <${email}>` : from.name;
  return {
    id,
    pasted_at,
    ...(item.occurred_at === undefined ? {} : { occurred_at: item.occurred_at }),
    ...(who === undefined ? {} : { from: who }),
    ...(subject ? { subject } : {}),
    ...(channel === undefined ? {} : { channel }),
    snippet: cutText(shortLine(text), MAX_SNIPPET).trimEnd(),
  };
}

/** 0, the beginning, for one that cannot be read: repeats are the same items. */
function decodeCursor(text: string | null): number {
  if (text === null) return 0;
  try {
    return cursorSchema.safeParse(JSON.parse(text)).data?.after ?? 0;
  } catch {
    return 0;
  }
}
