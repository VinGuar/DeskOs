import { type Clock, systemClock, type TimerHandle } from "../clock.ts";
import { DEFAULT_NOTE_FOLDERS, NoteRepository } from "../entities/note-repository.ts";
import {
  type ContextFact,
  type ContextSnapshot,
  contextSnapshotSchema,
  type WorkItem,
  workItemSchema,
} from "../entities/notes.ts";
import { type IndexChanges, syncNote } from "../search/index-sync.ts";
import type { NoteIndex } from "../search/note-index.ts";
import { errorCode } from "../storage/atomic.ts";
import { canonicalJson } from "../util/canonical-json.ts";
import { KeyedLock } from "../util/keyed-lock.ts";
import { type Vault, VaultPathError } from "../vault/vault.ts";
import { type ContextProvider, type ContextSubject, gatherContext } from "./provider.ts";
import { fieldNamesNote } from "./references.ts";
import { type BriefSummary, standingSummary, storedSummary } from "./summary.ts";

const WORK_ITEM = "work-item";
const SNAPSHOT = "context-snapshot";

/**
 * From the first change to gathering. With the 15 s a polling provider may
 * take to notice one, this leaves some of the 30 s of F3 AC1 for the work.
 */
export const DEFAULT_SNAPSHOT_DELAY_MS = 10_000;
/** Everything again this often: time passing changes facts too, and a failed provider may be back. */
export const DEFAULT_SNAPSHOT_REFRESH_MS = 5 * 60_000;
/** A provider that failed for this many work items in a row is left alone until the next gathering. */
const GIVE_UP_AFTER = 3;

/** What is worked on now comes first. */
const ORDER: readonly WorkItem["status"][] = [
  "in_progress",
  "blocked",
  "open",
  "done",
  "cancelled",
];

export interface SnapshotEngineOptions {
  vault: Vault;
  index: NoteIndex;
  /** Asked again each time, so providers may come and go. Ids are unique. */
  providers: () => readonly { id: string; provider: ContextProvider }[];
  clock?: Clock;
  delayMs?: number;
  refreshMs?: number;
  /** For each provider and work item. */
  providerTimeoutMs?: number;
  /** A work item or its snapshot changed: its id, or null when it may be any or several. */
  onChange?: (workItem: string | null) => void;
  onError?: (err: unknown) => void;
}

/**
 * Keeps one `context-snapshot` note per work item in step with what the
 * providers say (F3, M5-T02). Changes are collected for a moment, then the
 * work items are gone through one at a time. A note is written only when its
 * facts changed. Design: DECISIONS.md "Snapshot engine (M5-T02, part 1a)".
 */
export class SnapshotEngine {
  readonly #vault: Vault;
  readonly #index: NoteIndex;
  readonly #items: NoteRepository<typeof workItemSchema>;
  readonly #snapshots: NoteRepository<typeof contextSnapshotSchema>;
  readonly #providers: SnapshotEngineOptions["providers"];
  readonly #clock: Clock;
  readonly #delayMs: number;
  readonly #refreshMs: number;
  readonly #providerTimeoutMs: number | undefined;
  readonly #onChange: (workItem: string | null) => void;
  readonly #onError: (err: unknown) => void;

  /** Null: not started. */
  #stop: AbortController | null = null;
  #timer: TimerHandle | null = null;
  #interval: TimerHandle | null = null;
  readonly #watched = new Map<ContextProvider, () => void>();
  /** Changed since the last gathering began. */
  #everything = false;
  readonly #changed = new Set<string>();
  /** Being gathered. First in, first out, so constant changes to one item starve no other. */
  readonly #queue = new Set<string>();
  #clean = false;
  readonly #failures = new Map<string, number>();
  #busy = false;
  #working: Promise<void> = Promise.resolve();
  /** One read and write of a snapshot at a time, so facts and summary do not undo each other. */
  readonly #writing = new KeyedLock();

  constructor(opts: SnapshotEngineOptions) {
    this.#vault = opts.vault;
    this.#index = opts.index;
    this.#items = new NoteRepository(opts.vault, opts.index, WORK_ITEM, workItemSchema);
    this.#snapshots = new NoteRepository(opts.vault, opts.index, SNAPSHOT, contextSnapshotSchema);
    this.#providers = opts.providers;
    this.#clock = opts.clock ?? systemClock;
    this.#delayMs = opts.delayMs ?? DEFAULT_SNAPSHOT_DELAY_MS;
    this.#refreshMs = opts.refreshMs ?? DEFAULT_SNAPSHOT_REFRESH_MS;
    this.#providerTimeoutMs = opts.providerTimeoutMs;
    this.#onChange = opts.onChange ?? (() => {});
    this.#onError = opts.onError ?? (() => {});
  }

  /** Gathers everything once, and from then on what changed. */
  start(): void {
    if (this.#stop) return;
    this.#stop = new AbortController();
    this.#interval = this.#clock.setInterval(() => this.refresh(), this.#refreshMs);
    this.refresh();
  }

  /** Resolves once nothing is being gathered or written any more. */
  async stop(): Promise<void> {
    this.#stop?.abort();
    this.#stop = null;
    this.#interval?.cancel();
    this.#timer?.cancel();
    this.#interval = this.#timer = null;
    for (const provider of [...this.#watched.keys()]) this.#unfollow(provider);
    this.#everything = this.#clean = false;
    this.#changed.clear();
    this.#queue.clear();
    await this.#working;
  }

  /** Any work item's facts may have changed, or the list of providers did. */
  refresh(): void {
    if (!this.#stop) return;
    this.#everything = true;
    this.#soon();
  }

  /** Tells of changed notes, once the index has them. */
  notesChanged(changes: IndexChanges): void {
    if (!this.#stop) return;
    // What a removed note was is not known any more.
    if (changes.removed.length > 0) this.#everything = true;
    const items = new Set<string | null>(changes.removed.length > 0 ? [null] : []);
    for (const path of changes.upserted) {
      const note = this.#index.get(path);
      // Plain notes are no provider's source, and are typed in all day.
      if (!note || note.status === "plain" || note.type === SNAPSHOT) continue;
      if (note.type === WORK_ITEM && note.id !== undefined) {
        this.#changed.add(note.id);
        items.add(note.id);
      } else {
        this.#everything = true;
        // It may have been a work item until now.
        if (note.status === "invalid") items.add(null);
      }
    }
    const [item = null] = items;
    if (items.size > 0) this.#onChange(items.size === 1 ? item : null);
    if (this.#everything || this.#changed.size > 0) this.#soon();
  }

  /**
   * Keeps a summary next to the facts it was made from. Gives back what of it
   * still holds by now, or null when that is nothing and nothing was kept.
   */
  keepSummary(id: string, summary: BriefSummary): Promise<BriefSummary | null> {
    return this.#writing.run(SNAPSHOT, async () => {
      const item = await this.#items.get(id);
      const known = item && this.#snapshotOf(item.path, id);
      const now = known ? await this.#read(known.path) : null;
      const standing = item && now ? standingSummary(summary, item, now.note.facts) : null;
      if (!now || !standing) return null;
      await this.#vault.update(now.path, { summary: standing });
      await syncNote(this.#vault, this.#index, now.path);
      this.#onChange(id);
      return standing;
    });
  }

  #snapshotOf(path: string, id: string) {
    return this.#snapshots.list().find((s) => fieldNamesNote(s.note.work_item, { path, id }));
  }

  /** Gathers what changed now, and resolves when nothing is left to do. */
  async idle(): Promise<void> {
    while (this.#timer || this.#busy) {
      if (this.#timer) {
        this.#timer.cancel();
        this.#begin();
      }
      await this.#working;
    }
  }

  /** From the first change, not the last: constant changes must not put it off for ever. */
  #soon(): void {
    this.#timer ??= this.#clock.setTimeout(() => this.#begin(), this.#delayMs);
  }

  #begin(): void {
    this.#timer = null;
    const { signal } = this.#stop ?? {};
    if (!signal) return;
    this.#failures.clear();
    if (this.#everything) {
      this.#follow();
      this.#clean = true;
      const items = this.#items.list();
      items.sort((a, b) => ORDER.indexOf(a.note.status) - ORDER.indexOf(b.note.status));
      for (const { note } of items) this.#queue.add(note.id);
    }
    for (const id of this.#changed) this.#queue.add(id);
    this.#everything = false;
    this.#changed.clear();
    if (this.#busy) return;
    this.#busy = true;
    this.#working = this.#work(signal);
  }

  async #work(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        if (this.#clean) {
          this.#clean = false;
          await this.#removeStrays(signal);
          continue;
        }
        const [id] = this.#queue;
        if (id === undefined) break;
        this.#queue.delete(id);
        await this.#capture(id, signal);
      } catch (err) {
        // The next refresh tries again.
        if (!signal.aborted) this.#onError(err);
      }
    }
    this.#busy = false;
  }

  async #capture(id: string, signal: AbortSignal): Promise<void> {
    const work = await this.#items.get(id);
    if (!work) return;
    const { path, note: item, body } = work;
    const subject: ContextSubject = {
      id,
      title: item.title,
      status: item.status,
      path,
      item,
      body,
    };
    const known = this.#snapshotOf(path, id);
    // Finished work gets no new snapshot. One it has is kept right, so it outlives no source.
    if (!known && (item.status === "done" || item.status === "cancelled")) return;

    const providers = this.#providers();
    const asked = providers.filter((p) => (this.#failures.get(p.id) ?? 0) < GIVE_UP_AFTER);
    const gathered = await gatherContext({
      providers: asked,
      subject,
      signal,
      clock: this.#clock,
      onError: this.#onError,
      ...(this.#providerTimeoutMs === undefined ? {} : { timeoutMs: this.#providerTimeoutMs }),
    });
    const answered = new Set<string>();
    for (const p of asked) {
      if (gathered.failed.includes(p.id)) {
        this.#failures.set(p.id, (this.#failures.get(p.id) ?? 0) + 1);
      } else {
        this.#failures.delete(p.id);
        answered.add(p.id);
      }
    }

    await this.#writing.run(SNAPSHOT, async () => {
      const before = known ? await this.#read(known.path) : null;
      const facts = joinFacts(
        providers.map((p) => p.id),
        answered,
        gathered.facts,
        before?.note.facts ?? [],
      );
      signal.throwIfAborted();
      const captured_at = new Date(this.#clock.now()).toISOString();
      if (before) {
        const same = canonicalJson(before.note.facts) === canonicalJson(facts);
        // It must not outlive its facts: they can be gone because their source was deleted.
        const had = before.note.summary;
        const stored = storedSummary(before.note);
        // The work item as it is by now: gathering took a while, and a summary may be newer.
        const current = stored ? ((await this.#items.get(id)) ?? work) : work;
        const summary = (stored && standingSummary(stored, current, facts)) ?? undefined;
        if (same && canonicalJson({ summary: had }) === canonicalJson({ summary })) return;
        await this.#vault.update(before.path, {
          ...(same ? {} : { captured_at, facts }),
          summary,
        });
        await syncNote(this.#vault, this.#index, before.path);
        this.#onChange(id);
      } else if (facts.length > 0) {
        const created = await this.#vault.create({
          type: SNAPSHOT,
          // For the file's name only.
          title: item.title,
          fields: { work_item: id, captured_at, facts },
          folder: DEFAULT_NOTE_FOLDERS[SNAPSHOT] as string,
        });
        await syncNote(this.#vault, this.#index, created.path);
        this.#onChange(id);
      }
    });
  }

  /**
   * Snapshots of work items that are gone, and second ones of the same item
   * (a copied file): nothing would keep their facts right any more. The file
   * goes, unless the owner wrote in it; then only the facts do.
   */
  async #removeStrays(signal: AbortSignal): Promise<void> {
    const items = this.#items.list().map(({ path, note }) => ({ path, id: note.id }));
    const seen = new Set<string>();
    for (const { path, note } of this.#snapshots.list()) {
      if (signal.aborted) return;
      const item = items.find((i) => fieldNamesNote(note.work_item, i));
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        continue;
      }
      try {
        await this.#writing.run(SNAPSHOT, async () => {
          const stray = await this.#read(path);
          if (!stray) return;
          const { facts, summary } = stray.note;
          if (stray.body.trim() === "") await this.#vault.remove(path);
          else if (facts.length > 0 || summary !== undefined) {
            await this.#vault.update(path, { facts: [], summary: undefined });
          }
          await syncNote(this.#vault, this.#index, path);
        });
      } catch (err) {
        this.#onError(err);
      }
    }
  }

  /** A snapshot fresh from disk, by path: copies share their id. Null when it is none any more. */
  async #read(path: string): Promise<{ path: string; note: ContextSnapshot; body: string } | null> {
    try {
      const read = await this.#vault.read(path);
      if (read.status === "entity" && read.frontmatter.type === SNAPSHOT) {
        return { path, note: read.frontmatter as ContextSnapshot, body: read.body };
      }
    } catch (err) {
      if (errorCode(err) !== "ENOENT" && !(err instanceof VaultPathError)) throw err;
    }
    await syncNote(this.#vault, this.#index, path);
    return null;
  }

  /** Watches the providers there are now. Before they are asked, so no change falls in between. */
  #follow(): void {
    const now = new Set(this.#providers().map((p) => p.provider));
    for (const provider of [...this.#watched.keys()]) {
      if (!now.has(provider)) this.#unfollow(provider);
    }
    for (const provider of now) {
      if (this.#watched.has(provider) || !provider.watch) continue;
      try {
        this.#watched.set(
          provider,
          provider.watch(() => this.refresh()),
        );
      } catch (err) {
        this.#onError(err);
      }
    }
  }

  #unfollow(provider: ContextProvider): void {
    const stop = this.#watched.get(provider);
    this.#watched.delete(provider);
    try {
      stop?.();
    } catch (err) {
      this.#onError(err);
    }
  }
}

/**
 * The facts of a snapshot: what each provider says now, or what it said
 * before when it gave no answer. A provider that is no longer there says
 * nothing.
 */
export function joinFacts(
  providers: readonly string[],
  answered: ReadonlySet<string>,
  now: readonly ContextFact[],
  before: readonly ContextFact[],
): ContextFact[] {
  return providers.flatMap((id) =>
    (answered.has(id) ? now : before).filter((f) => f.provider === id),
  );
}
