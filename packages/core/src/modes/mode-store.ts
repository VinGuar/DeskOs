import { z } from "zod";
import { parseHotkey } from "../os/os-adapter.ts";
import {
  type AtomicWriteOptions,
  errorCode,
  readFileGuarded,
  writeFileAtomic,
} from "../storage/atomic.ts";
import { CorruptRecordError } from "../storage/json-store.ts";
import { type Mode, type ModeInput, modeSchema } from "./mode.ts";

/**
 * A workspace's saved modes, in the owner's order, in one file
 * (`.deskos/modes.json`). One file keeps the order (mode 1 to 9 hotkeys)
 * and avoids per-mode file names, which Windows reserves for some ids
 * (`con`, `nul`). Writes are serialized and atomic.
 */

export const MAX_MODES = 100;

const fileSchema = z.object({
  version: z.literal(1),
  modes: z.array(modeSchema).max(MAX_MODES),
});

export class ModeConflictError extends Error {
  readonly code: "mode_exists" | "hotkey_taken" | "too_many_modes";
  constructor(code: ModeConflictError["code"], message: string) {
    super(message);
    this.name = "ModeConflictError";
    this.code = code;
  }
}

export class UnknownModeError extends Error {
  constructor(id: string) {
    super(`no mode ${id}`);
    this.name = "UnknownModeError";
  }
}

export interface ModeStoreOptions {
  /** The file, usually `<workspace>/.deskos/modes.json`. */
  file: string;
  writeOpts?: AtomicWriteOptions;
}

export interface SaveModeOptions {
  /** The id the mode had before this save, when editing (and possibly renaming). */
  replaces?: string;
}

function combo(mode: Mode): string | null {
  return mode.hotkey === undefined ? null : parseHotkey(mode.hotkey).combo;
}

export class ModeStore {
  readonly file: string;
  readonly #writeOpts: AtomicWriteOptions;
  #chain: Promise<unknown> = Promise.resolve();

  constructor(opts: ModeStoreOptions) {
    this.file = opts.file;
    this.#writeOpts = opts.writeOpts ?? {};
  }

  /** Every mode, in order. Throws CorruptRecordError if the file is unreadable or invalid. */
  async list(): Promise<Mode[]> {
    let text: string;
    try {
      text = await readFileGuarded(this.file);
    } catch (err) {
      if (errorCode(err) === "ENOENT") return [];
      throw err;
    }
    try {
      return fileSchema.parse(JSON.parse(text)).modes;
    } catch (err) {
      throw new CorruptRecordError(this.file, err);
    }
  }

  async get(id: string): Promise<Mode | undefined> {
    return (await this.list()).find((m) => m.id === id);
  }

  /**
   * Creates a mode (at the end) or replaces one in place. A new id may not
   * be taken by another mode, and no two modes share a hotkey.
   */
  async save(input: ModeInput, opts: SaveModeOptions = {}): Promise<Mode> {
    const mode = modeSchema.parse(input);
    return this.#serial(async () => {
      const modes = await this.list();
      const at = opts.replaces === undefined ? -1 : modes.findIndex((m) => m.id === opts.replaces);
      if (opts.replaces !== undefined && at < 0) throw new UnknownModeError(opts.replaces);
      const others = modes.filter((_, i) => i !== at);
      if (others.some((m) => m.id === mode.id)) {
        throw new ModeConflictError("mode_exists", `a mode named ${mode.id} already exists`);
      }
      const key = combo(mode);
      const holder = key === null ? undefined : others.find((m) => combo(m) === key);
      if (holder) {
        throw new ModeConflictError("hotkey_taken", `${key} already opens ${holder.id}`);
      }
      if (at < 0 && modes.length >= MAX_MODES) {
        throw new ModeConflictError("too_many_modes", `at most ${MAX_MODES} modes`);
      }
      const next = at < 0 ? [...modes, mode] : modes.map((m, i) => (i === at ? mode : m));
      await this.#write(next);
      return mode;
    });
  }

  /** True if it was there. */
  remove(id: string): Promise<boolean> {
    return this.#serial(async () => {
      const modes = await this.list();
      const next = modes.filter((m) => m.id !== id);
      if (next.length === modes.length) return false;
      await this.#write(next);
      return true;
    });
  }

  /** Puts the modes in this order. Every saved id exactly once. */
  reorder(ids: readonly string[]): Promise<Mode[]> {
    return this.#serial(async () => {
      const modes = await this.list();
      const byId = new Map(modes.map((m) => [m.id, m]));
      if (ids.length !== modes.length || new Set(ids).size !== ids.length) {
        throw new UnknownModeError(ids.find((id) => !byId.has(id)) ?? "(the list does not match)");
      }
      const next = ids.map((id) => {
        const m = byId.get(id);
        if (!m) throw new UnknownModeError(id);
        return m;
      });
      await this.#write(next);
      return next;
    });
  }

  async #write(modes: Mode[]): Promise<void> {
    const body = fileSchema.parse({ version: 1, modes });
    await writeFileAtomic(this.file, `${JSON.stringify(body, null, 2)}\n`, this.#writeOpts);
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(fn, fn);
    this.#chain = run.catch(() => {});
    return run;
  }
}
