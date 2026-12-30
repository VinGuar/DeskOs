import type { RelatedItem, SyncedContextSource } from "../chat/synced-source.ts";
import { type Clock, systemClock } from "../clock.ts";
import type { NoteIndex } from "../search/note-index.ts";
import {
  type ContextProvider,
  type ContextSubject,
  factRef,
  type ProvidedFact,
} from "./provider.ts";
import { fieldNamesNote, type References, referencesOf, targetIsNote } from "./references.ts";

/** What these providers need of `SyncedContextSource`. */
export type RelatedItems = Pick<SyncedContextSource, "related" | "open" | "watch">;

interface CoreProviderOptions {
  index: NoteIndex;
  synced: RelatedItems;
}

const MAX_THREADS = 5;
const MAX_UPCOMING = 3;
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

/** Notes of a type that name the work item, or that it names. */
function linkedNotes(index: NoteIndex, type: string, subject: ContextSubject, refs: References) {
  return index
    .list({ type, status: "entity" })
    .map((n) => ({ path: n.path, id: n.id as string, title: n.title, fields: n.frontmatter ?? {} }))
    .filter(
      ({ path, id, fields }) =>
        refs.ids.includes(id) ||
        refs.notes.some((t) => targetIsNote(t, { path, id })) ||
        fieldNamesNote(fields.work_item, subject) ||
        (Array.isArray(fields.links) && fields.links.some((l) => fieldNamesNote(l, subject))),
    );
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** A moment, or the start of a day where this computer is. */
function parseTime(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined;
  const at = Date.parse(isDay(v) ? `${v}T00:00:00` : v);
  return Number.isFinite(at) ? at : undefined;
}
const isDay = (v: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(v);

/**
 * Conversations about the work item: thread notes linked to it, and synced
 * messages and mail that name it. One fact per conversation, by its latest
 * message.
 */
export class ThreadsContextProvider implements ContextProvider {
  readonly label = "Conversations";
  readonly #index: NoteIndex;
  readonly #synced: RelatedItems;

  constructor(opts: CoreProviderOptions) {
    this.#index = opts.index;
    this.#synced = opts.synced;
  }

  watch(changed: () => void): () => void {
    return this.#synced.watch(changed);
  }

  async collect(subject: ContextSubject, signal: AbortSignal): Promise<ProvidedFact[]> {
    const refs = referencesOf(subject);
    const found: { at: number; linked: boolean; fact: () => Promise<ProvidedFact | null> }[] = [];

    for (const note of linkedNotes(this.#index, "thread", subject, refs)) {
      const at = parseTime(note.fields.last_activity_at) ?? parseTime(note.fields.updated_at) ?? 0;
      found.push({
        at,
        linked: true,
        fact: async () => ({
          label: "Linked conversation",
          value: note.title,
          source_ref: factRef("note", note.path),
          observed_at: iso(at),
        }),
      });
    }

    const threads = new Map<string, RelatedItem[]>();
    for (const item of await this.#synced.related(refs, ["message", "email"], signal)) {
      const key = item.thread ?? item.id;
      const known = threads.get(key);
      if (known) known.push(item);
      else threads.set(key, [item]);
    }
    for (const items of threads.values()) {
      const latest = items.reduce((a, b) => ((b.at ?? 0) > (a.at ?? 0) ? b : a));
      const linked = items.some((i) => i.linked);
      found.push({
        at: latest.at ?? 0,
        linked,
        fact: async () => {
          const opened = await this.#synced.open(latest.id);
          if (!opened) return null;
          const count = items.length > 1 ? ` (latest of ${items.length} messages)` : "";
          return {
            label: linked ? "Linked conversation" : "Related conversation",
            value: `${opened.title}${count}`,
            source_ref: factRef(latest.kind, latest.id),
            ...(latest.at === undefined ? {} : { observed_at: iso(latest.at) }),
          };
        },
      });
    }

    found.sort((a, b) => Number(b.linked) - Number(a.linked) || b.at - a.at);
    const facts: ProvidedFact[] = [];
    for (const f of found) {
      if (facts.length >= MAX_THREADS || signal.aborted) break;
      const fact = await f.fact();
      if (fact) facts.push(fact);
    }
    return facts;
  }
}

interface Timed {
  title: string;
  ref: string;
  start: number;
  end: number;
  occurs_at: string;
}

/**
 * Events about the work item: event notes linked to it, and synced calendar
 * events that name it. The next few (one per series), and the last one that
 * is over.
 */
export class EventsContextProvider implements ContextProvider {
  readonly label = "Events";
  readonly #index: NoteIndex;
  readonly #synced: RelatedItems;
  readonly #clock: Clock;

  constructor(opts: CoreProviderOptions & { clock?: Clock }) {
    this.#index = opts.index;
    this.#synced = opts.synced;
    this.#clock = opts.clock ?? systemClock;
  }

  watch(changed: () => void): () => void {
    return this.#synced.watch(changed);
  }

  async collect(subject: ContextSubject, signal: AbortSignal): Promise<ProvidedFact[]> {
    const refs = referencesOf(subject);
    const events: Timed[] = [];

    for (const { path, title, fields } of linkedNotes(this.#index, "event", subject, refs)) {
      const timed = timesOf(fields.starts_at, fields.ends_at);
      if (timed) events.push({ title, ref: factRef("note", path), ...timed });
    }
    for (const item of await this.#synced.related(refs, ["event"], signal)) {
      const timed = timesOf(item.starts, item.ends);
      if (!timed) continue;
      events.push({ title: item.title, ref: factRef("event", item.id), ...timed });
    }

    const now = this.#clock.now();
    const series = new Set<string>();
    const upcoming = events
      .filter((e) => e.end > now)
      .sort((a, b) => a.start - b.start)
      .filter((e) => !series.has(e.title) && series.add(e.title))
      .slice(0, MAX_UPCOMING);
    const last = events.filter((e) => e.end <= now).sort((a, b) => b.start - a.start)[0];

    const fact = (label: string, e: Timed): ProvidedFact => ({
      label,
      value: e.title,
      source_ref: e.ref,
      occurs_at: e.occurs_at,
    });
    return [
      ...upcoming.map((e) => fact("Upcoming event", e)),
      ...(last ? [fact("Last event", last)] : []),
    ];
  }
}

/** Without an end, a day lasts a day and anything else an hour. */
function timesOf(starts: unknown, ends: unknown): Omit<Timed, "title" | "ref"> | null {
  const start = parseTime(starts);
  if (start === undefined) return null;
  const day = isDay(starts as string);
  return {
    start,
    end: parseTime(ends) ?? start + (day ? DAY_MS : HOUR_MS),
    occurs_at: day ? (starts as string) : iso(start),
  };
}
