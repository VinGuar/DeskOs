import { randomBytes } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { type Clock, systemClock } from "../clock.ts";

/** The file operations atomic writes use. Swappable so tests can inject faults. */
export interface AtomicFs {
  writeFile(file: string, data: string | Uint8Array): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(file: string): Promise<void>;
  mkdir(dir: string): Promise<void>;
}

export const nodeAtomicFs: AtomicFs = {
  writeFile: (file, data) => fsp.writeFile(file, data, { flush: true }),
  rename: (from, to) => fsp.rename(from, to),
  unlink: (file) => fsp.unlink(file),
  mkdir: async (dir) => {
    await fsp.mkdir(dir, { recursive: true });
  },
};

export interface AtomicWriteOptions {
  fs?: AtomicFs;
  clock?: Clock;
  /** Delays between rename attempts. Windows returns EPERM/EBUSY/EACCES while another process holds the target. */
  retryDelaysMs?: readonly number[];
}

/**
 * About 3 s in total. On Windows a reader that has the target open (an index
 * scan, a UI request reading a record) makes rename fail until it closes.
 */
const DEFAULT_RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320, 500, 1000, 1000] as const;
const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Keeps this process's own reads of a file and renames over it apart. On
 * Windows, replacing a file fails while any handle to it is open, so a UI
 * polling a record could otherwise make the write that changes it fail.
 * Readers share; a rename waits for them and holds new readers back until it
 * is done, so steady reads cannot starve a write. Other processes are covered
 * by the rename retries only.
 */
export class PathGate {
  readonly #state = new Map<
    string,
    { readers: number; writing: Promise<void> | null; drained: (() => void)[] }
  >();

  async read<T>(file: string, fn: () => Promise<T>): Promise<T> {
    const key = gateKey(file);
    let s = this.#entry(key);
    while (s.writing) {
      await s.writing;
      s = this.#entry(key);
    }
    s.readers++;
    try {
      return await fn();
    } finally {
      s.readers--;
      if (s.readers === 0) for (const done of s.drained.splice(0)) done();
      this.#tidy(key, s);
    }
  }

  async write<T>(file: string, fn: () => Promise<T>): Promise<T> {
    const key = gateKey(file);
    let s = this.#entry(key);
    while (s.writing) {
      await s.writing;
      s = this.#entry(key);
    }
    let release!: () => void;
    s.writing = new Promise<void>((r) => {
      release = r;
    });
    try {
      while (s.readers > 0) await new Promise<void>((r) => s.drained.push(r));
      return await fn();
    } finally {
      s.writing = null;
      release();
      this.#tidy(key, s);
    }
  }

  /** Paths with readers or a writer in flight. For tests. */
  get size(): number {
    return this.#state.size;
  }

  #entry(key: string) {
    let s = this.#state.get(key);
    if (!s) {
      s = { readers: 0, writing: null, drained: [] };
      this.#state.set(key, s);
    }
    return s;
  }

  #tidy(key: string, s: { readers: number; writing: Promise<void> | null }): void {
    if (s.readers === 0 && s.writing === null && this.#state.get(key) === s)
      this.#state.delete(key);
  }
}

function gateKey(file: string): string {
  const abs = path.resolve(file);
  return process.platform === "win32" || process.platform === "darwin" ? abs.toLowerCase() : abs;
}

/** The process-wide gate `writeFileAtomic` and `readFileGuarded` share. */
export const pathGate = new PathGate();

/** Reads a file without overlapping this process's atomic renames over it. */
export function readFileGuarded(file: string): Promise<string> {
  return pathGate.read(file, () => fsp.readFile(file, "utf8"));
}

/**
 * Write a file so readers see either the old content or the new content, never
 * a mix. Writes a temp file in the same directory, then renames it over the
 * target. On failure the temp file is removed and the old file is untouched.
 */
export async function writeFileAtomic(
  target: string,
  data: string | Uint8Array,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  const fs = opts.fs ?? nodeAtomicFs;
  const clock = opts.clock ?? systemClock;
  const delays = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const dir = path.dirname(target);
  // Leading dot keeps leftovers from a crash out of vault scans.
  const temp = path.join(dir, `.${path.basename(target)}.${randomBytes(4).toString("hex")}.tmp`);

  await fs.mkdir(dir);
  try {
    await fs.writeFile(temp, data);
    for (let attempt = 0; ; attempt++) {
      try {
        await pathGate.write(target, () => fs.rename(temp, target));
        return;
      } catch (err) {
        const delay = delays[attempt];
        if (delay === undefined || !RETRYABLE.has(errorCode(err))) throw err;
        await sleep(clock, delay);
      }
    }
  } catch (err) {
    await fs.unlink(temp).catch(() => {});
    throw err;
  }
}

export function errorCode(err: unknown): string {
  return typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";
}

function sleep(clock: Clock, ms: number): Promise<void> {
  return new Promise((resolve) => {
    clock.setTimeout(resolve, ms);
  });
}
