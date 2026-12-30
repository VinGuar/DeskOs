import { AiDisabledError } from "../ai-switch.ts";
import type { ChatFailure } from "../chat/chat-model.ts";
import { NoteRepository } from "../entities/note-repository.ts";
import { workItemSchema } from "../entities/notes.ts";
import type { NoteIndex } from "../search/note-index.ts";
import type { Vault } from "../vault/vault.ts";
import { readSnapshot } from "./brief.ts";
import type { BriefSummarizer, BriefSummary } from "./summary.ts";

/** Why the last summary the owner asked for is not there. */
export type SummaryProblem =
  /** `outdated`: the facts changed while it was made, and nothing of it holds. */
  | { reason: "no_facts" | "nothing_traceable" | "outdated" }
  | { reason: "failed"; failure: ChatFailure; message: string };

export interface SummaryRun {
  running: boolean;
  /** Null: the last one went well, was stopped, or there was none since DeskOS started. */
  problem: SummaryProblem | null;
}

export class SummaryBusyError extends Error {
  constructor() {
    super("a summary of this work item is being made already");
    this.name = "SummaryBusyError";
  }
}

export class NoSuchWorkItemError extends Error {
  constructor() {
    super("there is no such work item");
    this.name = "NoSuchWorkItemError";
  }
}

export interface SummaryRunsOptions {
  vault: Vault;
  index: NoteIndex;
  summarizer: Pick<BriefSummarizer, "summarize" | "aiEnabled">;
  /** Stores a summary and gives back what still holds of it: `SnapshotEngine.keepSummary`. */
  keep: (workItem: string, summary: BriefSummary) => Promise<BriefSummary | null>;
  /** A summary began or ended. */
  onChange?: (workItem: string) => void;
  onError?: (err: unknown) => void;
}

/**
 * The summaries the owner asked for, one at a time per work item (F3,
 * M5-T02). They go on in the background, so leaving the page loses nothing.
 * Design: DECISIONS.md "Summaries in the daemon (M5-T02, part 3b-1)".
 */
export class SummaryRuns {
  readonly #o: SummaryRunsOptions;
  readonly #items: NoteRepository<typeof workItemSchema>;
  readonly #running = new Map<string, { stop: AbortController; done: Promise<void> }>();
  readonly #problems = new Map<string, SummaryProblem>();
  #closed = false;

  constructor(opts: SummaryRunsOptions) {
    this.#o = opts;
    this.#items = new NoteRepository(opts.vault, opts.index, "work-item", workItemSchema);
  }

  status(id: string): SummaryRun {
    return { running: this.#running.has(id), problem: this.#problems.get(id) ?? null };
  }

  /**
   * Resolves once it has begun. Throws `AiDisabledError`, `SummaryBusyError`,
   * or `NoSuchWorkItemError`.
   */
  async start(id: string): Promise<void> {
    const item = await this.#items.get(id);
    if (!item) throw new NoSuchWorkItemError();
    if (!this.#o.summarizer.aiEnabled) {
      // Sends nothing: it writes the refusal down and throws.
      await this.#o.summarizer.summarize(item, null, new AbortController().signal);
      throw new AiDisabledError("a summary");
    }
    if (this.#closed) throw new Error("the workspace is closing");
    if (this.#running.has(id)) throw new SummaryBusyError();
    const stop = new AbortController();
    this.#problems.delete(id);
    const run = async () => {
      let problem: SummaryProblem | null;
      try {
        const snapshot = readSnapshot(this.#o.index, { path: item.path, id });
        const result = await this.#o.summarizer.summarize(item, snapshot, stop.signal);
        if (result.status === "made") {
          problem = (await this.#o.keep(id, result.summary)) ? null : { reason: "outdated" };
        } else if (result.status === "none") {
          problem = { reason: result.reason };
        } else {
          const { reason: failure, message } = result;
          problem = failure === "cancelled" ? null : { reason: "failed", failure, message };
        }
      } catch (err) {
        this.#o.onError?.(err);
        problem = { reason: "failed", failure: "crashed", message: "DeskOS could not keep it" };
      }
      this.#running.delete(id);
      if (problem) this.#problems.set(id, problem);
      this.#o.onChange?.(id);
    };
    // After this turn, so the entry is there before the run can end.
    const done = Promise.resolve().then(run);
    this.#running.set(id, { stop, done });
    this.#o.onChange?.(id);
  }

  /** False: none was being made. */
  cancel(id: string): boolean {
    const run = this.#running.get(id);
    run?.stop.abort();
    return run !== undefined;
  }

  /** Stops them all, and resolves once none writes any more. */
  async close(): Promise<void> {
    this.#closed = true;
    const runs = [...this.#running.values()];
    for (const { stop } of runs) stop.abort();
    await Promise.all(runs.map((r) => r.done));
  }
}
