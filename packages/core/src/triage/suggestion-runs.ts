import { AiDisabledError } from "../ai-switch.ts";
import type { ChatFailure } from "../chat/chat-model.ts";
import type { SyncedItemStore } from "../connectors/synced-items.ts";
import type { TriageItem } from "./item.ts";
import type { TriageList } from "./list.ts";
import { ownEvidence, type TriageSuggester, type TriageSuggestion } from "./suggest.ts";

/** Why the last suggestion the owner asked for is not there. */
export type SuggestionProblem =
  /** `outdated`: the messages changed while it was made. */
  | { reason: "no_sources" | "nothing_asked" | "nothing_traceable" | "outdated" }
  | { reason: "failed"; failure: ChatFailure; message: string };

export interface SuggestionState {
  readonly running: boolean;
  /** Null: the last one went well, or was stopped. */
  readonly problem: SuggestionProblem | null;
  /** `reply_dropped`: the model wrote a reply, and it did not pass. */
  readonly made: { readonly suggestion: TriageSuggestion; readonly reply_dropped: boolean } | null;
}

export class SuggestionBusyError extends Error {
  constructor() {
    super("a suggestion for this item is being made already");
    this.name = "SuggestionBusyError";
  }
}

export class NoSuchTriageItemError extends Error {
  constructor() {
    super("nothing waits there");
    this.name = "NoSuchTriageItemError";
  }
}

export class TriageItemChangedError extends Error {
  constructor() {
    super("the thread is shown as another item now");
    this.name = "TriageItemChangedError";
  }
}

export interface SuggestionRunsOptions {
  items: Pick<SyncedItemStore, "subscribe">;
  list: Pick<TriageList, "read">;
  suggester: Pick<TriageSuggester, "suggest" | "aiEnabled">;
  /** One began or ended. What is dropped because a message changed, the list tells. */
  onChange?: () => void;
  onError?: (err: unknown) => void;
}

interface Entry {
  /** The messages of the thread that waited then: `ownEvidence`. */
  evidence: ReadonlySet<string>;
  made: SuggestionState["made"];
  problem: SuggestionProblem | null;
  run: { readonly stop: AbortController; done: Promise<void>; outdated: boolean } | null;
}

/**
 * The suggestions the owner asked for, one at a time per item (F4, M5-T04).
 * They go on in the background. In memory only, and each goes as soon as a
 * message it rests on changes, is purged, or is deleted, so none outlives what
 * it was made from. Design: DECISIONS.md "Suggestions in the daemon (M5-T04,
 * part 3b)".
 */
export class SuggestionRuns {
  readonly #o: SuggestionRunsOptions;
  /** By the item's id. */
  readonly #entries = new Map<string, Entry>();
  readonly #unsubscribe: () => void;
  #closed = false;

  constructor(opts: SuggestionRunsOptions) {
    this.#o = opts;
    this.#unsubscribe = opts.items.subscribe((connectorId, sourceIds) => {
      this.#drop(connectorId, sourceIds);
    });
  }

  /**
   * What there is for the items of a list just read, by item id. Forgets what
   * is about none of them, or about fewer or more messages than wait now.
   */
  follow(items: readonly TriageItem[]): Map<string, SuggestionState> {
    const evidence = new Map(items.map((i) => [i.id, ownEvidence(i)]));
    const states = new Map<string, SuggestionState>();
    for (const [id, entry] of this.#entries) {
      const now = evidence.get(id);
      const holds = now !== undefined && same(entry.evidence, now);
      const running = entry.run !== null;
      if (!holds && !running) this.#entries.delete(id);
      else if (now !== undefined) {
        states.set(id, { running, problem: entry.problem, made: holds ? entry.made : null });
      }
    }
    return states;
  }

  /**
   * Resolves once it has begun. Only for the item as it is now. Throws
   * `NoSuchTriageItemError`, `TriageItemChangedError`, `AiDisabledError`, or
   * `SuggestionBusyError`.
   */
  async start({ thread, item: id }: { thread: string; item: string }): Promise<void> {
    const { list, suggester } = this.#o;
    const item = (await list.read()).find((i) => i.thread === thread);
    if (!item) throw new NoSuchTriageItemError();
    if (item.id !== id) throw new TriageItemChangedError();
    if (!suggester.aiEnabled) {
      // Sends nothing: it writes the refusal down and throws.
      await suggester.suggest(item, new AbortController().signal);
      throw new AiDisabledError("a suggested reply");
    }
    if (this.#closed) throw new Error("the workspace is closing");
    const before = this.#entries.get(id);
    if (before?.run) throw new SuggestionBusyError();
    const evidence = ownEvidence(item);
    const run = { stop: new AbortController(), done: Promise.resolve(), outdated: false };
    const entry: Entry = {
      evidence,
      // The earlier one stays until there is a new one.
      made: before && same(before.evidence, evidence) ? before.made : null,
      problem: null,
      run,
    };
    this.#entries.set(id, entry);
    // After this turn, so that it is told as begun before it can end.
    run.done = Promise.resolve().then(() => this.#run(item, entry, run));
    this.#o.onChange?.();
  }

  /** False: none was being made. */
  cancel(id: string): boolean {
    const run = this.#entries.get(id)?.run;
    run?.stop.abort();
    return run != null;
  }

  /** Stops them all, and resolves once none runs any more. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#unsubscribe();
    const runs = [...this.#entries.values()].flatMap((e) => (e.run ? [e.run] : []));
    for (const { stop } of runs) stop.abort();
    await Promise.all(runs.map((r) => r.done));
    this.#entries.clear();
  }

  async #run(item: TriageItem, entry: Entry, run: NonNullable<Entry["run"]>): Promise<void> {
    try {
      const result = await this.#o.suggester.suggest(item, run.stop.signal);
      if (this.#closed) return;
      const now = (await this.#o.list.read()).find((i) => i.id === item.id);
      const evidence = now === undefined ? null : ownEvidence(now);
      if (evidence === null) {
        this.#entries.delete(item.id);
      } else if (run.outdated || !same(entry.evidence, evidence)) {
        // About the item as it is now, so that the owner gets to see why.
        entry.evidence = evidence;
        entry.made = null;
        entry.problem = { reason: "outdated" };
      } else if (result.status === "made") {
        entry.made = { suggestion: result.suggestion, reply_dropped: result.reply_dropped };
      } else if (result.status === "none") {
        entry.problem = { reason: result.reason };
      } else if (result.reason !== "cancelled") {
        entry.problem = { reason: "failed", failure: result.reason, message: result.message };
      }
    } catch (err) {
      this.#o.onError?.(err);
      entry.problem = { reason: "failed", failure: "crashed", message: "DeskOS could not make it" };
    } finally {
      entry.run = null;
      this.#o.onChange?.();
    }
  }

  #drop(connectorId: string, sourceIds: readonly string[] | null): void {
    const changed = sourceIds && new Set(sourceIds.map((s) => `${connectorId}/${s}`));
    for (const [id, entry] of this.#entries) {
      const touched = [...entry.evidence].some((e) =>
        changed ? changed.has(e) : e.startsWith(`${connectorId}/`),
      );
      if (!touched) continue;
      entry.made = null;
      if (entry.run) {
        entry.run.outdated = true;
        entry.run.stop.abort();
      } else this.#entries.delete(id);
    }
  }
}

const same = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((id) => b.has(id));
