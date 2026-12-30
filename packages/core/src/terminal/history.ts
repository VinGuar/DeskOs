import path from "node:path";
import { z } from "zod";
import { type Clock, systemClock, type TimerHandle } from "../clock.ts";
import { redactSecrets } from "../redact/secrets.ts";
import { lastLines, redactTerminal } from "../redact/terminal.ts";
import { isInsideRoots, realOrResolved } from "../sandbox/sandbox.ts";
import { CorruptRecordError, JsonStore } from "../storage/json-store.ts";
import { cutText, oneLine, tidyText } from "../util/text.ts";
import { randomShortId } from "../vault/naming.ts";

/**
 * The last commands the owner ran in the workspace folder (F3). Off unless
 * the owner turns it on. Redacted before anything is written, small, and
 * deleted after a few days. One file per command, so the recorder, which is a
 * process of its own, and the daemon need no lock between them. Design:
 * DECISIONS.md "Terminal history (M5-T01, part 3a)".
 */

export const DEFAULT_TERMINAL_KEEP_DAYS = 7;
export const MAX_TERMINAL_RECORDS = 200;
const MAX_COMMAND_CHARS = 1000;
const MAX_OUTPUT_CHARS = 4000;
const DEFAULT_POLL_MS = 15_000;
const DAY_MS = 86_400_000;

const terminalRecordSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  /** One command line, redacted. Untrusted like any text. */
  command: z.string().min(1).max(MAX_COMMAND_CHARS),
  /** Where it ran, from the workspace folder, with `/`. Empty: the folder itself. */
  folder: z.string(),
  /** What was checked out there, as the recorder names it. */
  checkout: z.string().nullable(),
  /** Null: not known. */
  exit_code: z.number().int().nullable(),
  /** The end of what it printed, redacted. Null: not recorded. */
  output: z.string().max(MAX_OUTPUT_CHARS).nullable(),
  ended_at: z.iso.datetime(),
});
export type TerminalRecord = z.output<typeof terminalRecordSchema>;

export interface TerminalInput {
  /** As it was typed. */
  command: string;
  /** Absolute. */
  cwd: string;
  checkout?: string | null;
  exitCode?: number | null;
  output?: string | null;
}

/** The history as packs see it: to look at only. */
export interface TerminalView {
  readonly workspaceId: string;
  /** The latest first. */
  list(): Promise<TerminalRecord[]>;
  /** Hears when commands came or went. Returns the way to stop. */
  subscribe(changed: () => void): () => void;
}

export interface TerminalHistoryOptions {
  /** The workspace's `.deskos` folder. Records go in `terminal/` under it. */
  internalDir: string;
  workspaceId: string;
  /** The workspace folder. Commands run elsewhere are not kept. */
  folder: string;
  keepDays?: number;
  /** How often a started history looks for new and old records. Default 15 s. */
  pollMs?: number;
  clock?: Clock;
  onError?: (err: unknown) => void;
}

export class TerminalHistory implements TerminalView {
  readonly workspaceId: string;
  readonly #folder: string;
  readonly #keepMs: number;
  readonly #pollMs: number;
  readonly #clock: Clock;
  readonly #onError: (err: unknown) => void;
  readonly #store: JsonStore<typeof terminalRecordSchema>;
  readonly #listeners = new Set<() => void>();
  #timer: TimerHandle | null = null;
  #running = false;
  #looking: Promise<void> = Promise.resolve();
  #seen: string | null = null;

  constructor(opts: TerminalHistoryOptions) {
    this.workspaceId = opts.workspaceId;
    this.#folder = path.resolve(opts.folder);
    this.#keepMs = (opts.keepDays ?? DEFAULT_TERMINAL_KEEP_DAYS) * DAY_MS;
    this.#pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
    this.#clock = opts.clock ?? systemClock;
    this.#onError = opts.onError ?? (() => {});
    this.#store = new JsonStore(path.join(opts.internalDir, "terminal"), terminalRecordSchema, {
      clock: this.#clock,
    });
  }

  /**
   * Keeps a command. Null when it is not for keeping: run outside the
   * workspace folder, or typed with a space in front, which is how shells are
   * told to forget one.
   */
  async add(input: TerminalInput): Promise<TerminalRecord | null> {
    if (/^\s/.test(input.command) || !path.isAbsolute(input.cwd)) return null;
    if (!isInsideRoots(input.cwd, [this.#folder])) return null;
    const text = redactTerminal({ command: input.command, output: input.output ?? null });
    const command = cutText(oneLine(text.command), MAX_COMMAND_CHARS);
    if (command === "") return null;
    const output = text.output === null ? "" : lastLines(tidyText(text.output), MAX_OUTPUT_CHARS);
    const clean = (s: string) => redactSecrets(oneLine(s)).text;
    const now = this.#clock.now();
    const id = `${String(now).padStart(14, "0")}-${randomShortId()}`;
    const record = await this.#store.put(id, {
      id,
      workspace_id: this.workspaceId,
      command,
      // Both with links followed: a shell may name the folder another way than the config does.
      folder: clean(
        path
          .relative(realOrResolved(this.#folder), realOrResolved(input.cwd))
          .split(path.sep)
          .join("/"),
      ),
      checkout: input.checkout ? clean(input.checkout) || null : null,
      exit_code: input.exitCode ?? null,
      output: output === "" ? null : output,
      ended_at: new Date(now).toISOString(),
    });
    await this.#prune();
    return record;
  }

  async list(): Promise<TerminalRecord[]> {
    const out: TerminalRecord[] = [];
    for (const id of await this.#prune()) {
      try {
        const record = await this.#store.get(id);
        if (record?.workspace_id === this.workspaceId) out.push(record);
      } catch (err) {
        // It goes by its age like the others.
        if (!(err instanceof CorruptRecordError)) throw err;
        this.#onError(err);
      }
    }
    return out;
  }

  /** Deletes everything. Returns how many there were. */
  async clear(): Promise<number> {
    const ids = await this.#store.ids();
    for (const id of ids) await this.#store.delete(id);
    return ids.length;
  }

  subscribe(changed: () => void): () => void {
    const listener = () => changed();
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Looks now and then: deletes what is too old, and tells listeners what changed. */
  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    await this.#look();
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#timer?.cancel();
    this.#timer = null;
    await this.#looking;
  }

  #look(): Promise<void> {
    this.#looking = (async () => {
      try {
        const now = (await this.#prune()).join();
        const changed = this.#seen !== null && this.#seen !== now;
        this.#seen = now;
        if (changed) for (const tell of [...this.#listeners]) this.#tell(tell);
      } catch (err) {
        this.#onError(err);
      }
      if (this.#running)
        this.#timer = this.#clock.setTimeout(() => void this.#look(), this.#pollMs);
    })();
    return this.#looking;
  }

  #tell(listener: () => void): void {
    try {
      listener();
    } catch (err) {
      this.#onError(err);
    }
  }

  /** Deletes what is too old or too many. Returns the ids of the rest, the latest first. */
  async #prune(): Promise<string[]> {
    const since = this.#clock.now() - this.#keepMs;
    const kept: string[] = [];
    for (const id of (await this.#store.ids()).reverse()) {
      const at = Number(/^(\d{14})-/.exec(id)?.[1] ?? Number.NaN);
      if (at >= since && kept.length < MAX_TERMINAL_RECORDS) kept.push(id);
      else await this.#store.delete(id);
    }
    return kept;
  }
}
