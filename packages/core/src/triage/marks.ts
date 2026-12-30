import { createHash } from "node:crypto";
import path from "node:path";
import { type Clock, systemClock } from "../clock.ts";
import { CorruptRecordError, JsonStore } from "../storage/json-store.ts";
import { type TriageMark, triageMarkSchema } from "./feedback.ts";

/** Most marks kept, the newest. Far more than teach (`MAX_LEARNED_MARKS`). */
export const MAX_TRIAGE_MARKS = 500;

export interface TriageMarksOptions {
  /** The workspace's `.deskos` folder. Records go in `triage-marks/` under it. */
  internalDir: string;
  clock?: Clock;
  onError?: (err: unknown) => void;
}

/**
 * The owner's "wrong priority" marks in one workspace, one file per thread.
 * Calls must not overlap: `TriageList` makes them one after another.
 * Design: DECISIONS.md "Keeping the marks (M5-T04, part 2b)".
 */
export class TriageMarks {
  readonly #store: JsonStore<typeof triageMarkSchema>;
  readonly #onError: (err: unknown) => void;
  #byThread: Map<string, TriageMark> | undefined;

  constructor(opts: TriageMarksOptions) {
    this.#store = new JsonStore(path.join(opts.internalDir, "triage-marks"), triageMarkSchema, {
      clock: opts.clock ?? systemClock,
    });
    this.#onError = opts.onError ?? (() => {});
  }

  async all(): Promise<TriageMark[]> {
    return [...(await this.#load()).values()];
  }

  /** In place of the thread's earlier one. Past the limit the oldest go. */
  async put(mark: TriageMark): Promise<void> {
    const marks = await this.#load();
    marks.set(mark.thread, await this.#store.put(nameOf(mark.thread), mark));
    const oldest = [...marks.values()]
      .filter((m) => m.thread !== mark.thread)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    for (const { thread } of oldest.slice(0, Math.max(0, marks.size - MAX_TRIAGE_MARKS))) {
      // The new one is kept already: one too many does no harm.
      await this.remove(thread).catch((err: unknown) => this.#onError(err));
    }
  }

  /** False: there was none. */
  async remove(thread: string): Promise<boolean> {
    const marks = await this.#load();
    if (!marks.has(thread)) return false;
    await this.#store.delete(nameOf(thread));
    return marks.delete(thread);
  }

  /**
   * Deletes the marks on what a connector brought in. One on another
   * connector's thread stays, without the sender when this one named them.
   */
  async forget(connectorId: string): Promise<void> {
    const of = `${connectorId}/`;
    for (const mark of await this.all()) {
      if (mark.thread.startsWith(of)) await this.remove(mark.thread);
      else if (mark.sender?.startsWith(of)) {
        const { sender: _, ...rest } = mark;
        await this.put(rest);
      }
    }
  }

  async #load(): Promise<Map<string, TriageMark>> {
    if (this.#byThread) return this.#byThread;
    const marks = new Map<string, TriageMark>();
    for (const id of await this.#store.ids()) {
      try {
        const mark = await this.#store.get(id);
        if (mark) marks.set(mark.thread, mark);
      } catch (err) {
        // One broken mark must not take the list away.
        if (!(err instanceof CorruptRecordError)) throw err;
        this.#onError(err);
      }
    }
    this.#byThread = marks;
    return marks;
  }
}

/** Threads are named by their source: any characters, any length. */
const nameOf = (thread: string): string => createHash("sha256").update(thread).digest("hex");
