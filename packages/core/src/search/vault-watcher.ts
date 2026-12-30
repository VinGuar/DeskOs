import { existsSync, watch as fsWatch, readdirSync } from "node:fs";
import path from "node:path";
import { type Clock, systemClock, type TimerHandle } from "../clock.ts";
import { errorCode } from "../storage/atomic.ts";
import type { Vault } from "../vault/vault.ts";
import { emptyChanges, type IndexChanges, reconcileIndex, syncNote } from "./index-sync.ts";
import type { NoteIndex } from "./note-index.ts";

/** Starts watching `root` recursively. Calls `onEvent` with a root-relative path, or null if unknown. */
export type WatchFn = (
  root: string,
  onEvent: (relPath: string | null) => void,
  onError: (err: unknown) => void,
) => { close(): void };

type WatchedTree = ReturnType<WatchFn>;

const watchTree: WatchFn = (root, onEvent, onError) => {
  const w = fsWatch(root, { recursive: true }, (_event, filename) => {
    onEvent(filename === null ? null : String(filename));
  });
  w.on("error", onError);
  return w;
};

const vanished = (err: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(errorCode(err));

/**
 * The root alone, and each folder in it that holds notes with all below it.
 * Not one watch for everything: on Windows that makes each write below it
 * about three times as slow, and DeskOS writes to `.deskos` all the time; on
 * Linux it takes a watch for every file in there.
 */
const watchVisible: WatchFn = (root, onEvent, onError) => {
  const folders = new Map<string, WatchedTree>();
  const drop = (name: string) => {
    folders.get(name)?.close();
    folders.delete(name);
  };
  const follow = (name: string, triesLeft = 3) => {
    const dir = path.join(root, name);
    try {
      const tree = watchTree(
        dir,
        (p) => onEvent(p === null ? name : `${name}/${p}`),
        (err) => {
          // On Linux: something below came and went while Node looked at it. The watch goes on.
          if (vanished(err) && existsSync(dir)) return onEvent(name);
          tree.close();
          if (folders.get(name) === tree) folders.delete(name);
          // A deleted folder ends its watch this way on Windows.
          if (existsSync(dir)) onError(err);
          else onEvent(name);
        },
      );
      folders.set(name, tree);
    } catch (err) {
      if (!existsSync(dir)) return;
      if (vanished(err) && triesLeft > 0) follow(name, triesLeft - 1);
      else onError(err);
    }
  };
  /** Names as they are on disk, so a folder renamed in case only is not watched under both. */
  const followNew = () => {
    const names = new Set(
      readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => e.name),
    );
    for (const name of [...folders.keys()]) if (!names.has(name)) drop(name);
    for (const name of names) if (!folders.has(name)) follow(name);
  };
  const top = fsWatch(root, (event, filename) => {
    const name = filename === null ? null : String(filename);
    if (name?.startsWith(".")) return;
    if (event === "rename" || name === null) {
      // It may be another folder by the same name now.
      if (name !== null) drop(name);
      try {
        followNew();
      } catch (err) {
        onError(err);
      }
    }
    // After the watch is live, so what was put in the folder before is found.
    onEvent(name);
  });
  top.on("error", onError);
  const close = () => {
    top.close();
    for (const name of [...folders.keys()]) drop(name);
  };
  try {
    followNew();
  } catch (err) {
    close();
    throw err;
  }
  return { close };
};

/** macOS has one event stream for all of it, and adding a folder starts that over. */
export const nodeWatch: WatchFn = process.platform === "darwin" ? watchTree : watchVisible;

/** Changes are never put off longer than this, however many keep coming. */
const MAX_WAIT_MS = 2000;
/** From this many changed paths on (an install, a checkout), one full scan is cheaper than one for each. */
const MANY_PATHS = 200;

export interface VaultWatcherOptions {
  clock?: Clock;
  /** Wait this long after the last event before touching the index, but at most 2 s after the first. */
  debounceMs?: number;
  /** Full reconcile on this interval, as a backstop for events the OS drops. Null turns it off. */
  fullScanIntervalMs?: number | null;
  /**
   * Reconcile once right after start. Catches changes made between loading the
   * index and the OS watcher going live (macOS FSEvents drops events in that gap).
   * Default true.
   */
  rescanOnStart?: boolean;
  onChange?: (changes: IndexChanges) => void;
  onError?: (err: unknown) => void;
  watch?: WatchFn;
}

/**
 * Keeps a NoteIndex in step with a vault folder. File events are batched with a
 * debounce. A changed `.md` path is re-read alone; any other path (a folder
 * renamed or deleted, or something unknown) reconciles that subtree.
 */
export class VaultWatcher {
  readonly #vault: Vault;
  readonly #index: NoteIndex;
  readonly #clock: Clock;
  readonly #debounceMs: number;
  readonly #fullScanMs: number | null;
  readonly #rescanOnStart: boolean;
  readonly #onChange: (c: IndexChanges) => void;
  readonly #onError: (err: unknown) => void;
  readonly #watchFn: WatchFn;

  #handle: { close(): void } | null = null;
  #debounce: TimerHandle | null = null;
  /** When the first event not yet applied came. */
  #since: number | null = null;
  #interval: TimerHandle | null = null;
  #dirty = new Set<string>();
  #full = false;
  #running: Promise<void> = Promise.resolve();
  #busy = false;

  constructor(vault: Vault, index: NoteIndex, opts: VaultWatcherOptions = {}) {
    this.#vault = vault;
    this.#index = index;
    this.#clock = opts.clock ?? systemClock;
    this.#debounceMs = opts.debounceMs ?? 100;
    this.#fullScanMs = opts.fullScanIntervalMs === undefined ? 5 * 60_000 : opts.fullScanIntervalMs;
    this.#rescanOnStart = opts.rescanOnStart ?? true;
    this.#onChange = opts.onChange ?? (() => {});
    this.#onError = opts.onError ?? (() => {});
    this.#watchFn = opts.watch ?? nodeWatch;
  }

  start(): void {
    if (this.#handle) return;
    try {
      this.#handle = this.#watchFn(
        this.#vault.root,
        (p) => this.notify(p),
        (err) => {
          this.#onError(err);
          // Events may have been lost.
          this.notify(null);
        },
      );
    } catch (err) {
      // Linux can run out of watches. The full scans still find what changed.
      this.#handle = { close: () => {} };
      this.#onError(err);
    }
    if (this.#fullScanMs !== null) {
      this.#interval = this.#clock.setInterval(() => this.notify(null), this.#fullScanMs);
    }
    if (this.#rescanOnStart) this.notify(null);
  }

  /** Record a changed path (root-relative, either separator). Null means "something changed, rescan". */
  notify(relPath: string | null): void {
    if (relPath === null) {
      this.#full = true;
    } else {
      const p = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
      // Dot paths: .deskos (our own writes, including the snapshot), .obsidian, temp files.
      if (p === "" || p.split("/").some((s) => s.startsWith(".") || s === "")) return;
      this.#dirty.add(p);
    }
    this.#debounce?.cancel();
    const now = this.#clock.now();
    this.#since ??= now;
    // The clock can be set back: never longer than the debounce.
    const left = Math.max(0, this.#since + MAX_WAIT_MS - now);
    this.#debounce = this.#clock.setTimeout(
      () => {
        this.#debounce = null;
        void this.flush();
      },
      Math.min(this.#debounceMs, left),
    );
  }

  /** Apply pending events now. Flushes run one at a time. */
  flush(): Promise<void> {
    const run = this.#running.then(() => this.#apply());
    this.#running = run.catch(() => {});
    return run;
  }

  /** Resolves once nothing is pending or running. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.#busy || this.#debounce || this.#dirty.size > 0 || this.#full) {
      this.#debounce?.cancel();
      this.#debounce = null;
      await this.flush();
    }
  }

  async stop(): Promise<void> {
    this.#handle?.close();
    this.#handle = null;
    this.#interval?.cancel();
    this.#interval = null;
    this.#debounce?.cancel();
    this.#debounce = null;
    this.#dirty.clear();
    this.#full = false;
    this.#since = null;
    await this.#running;
  }

  async #apply(): Promise<void> {
    const full = this.#full || this.#dirty.size > MANY_PATHS;
    const dirty = [...this.#dirty].sort();
    this.#full = false;
    this.#since = null;
    this.#dirty.clear();
    if (!full && dirty.length === 0) return;

    this.#busy = true;
    const changes = emptyChanges();
    try {
      if (full) {
        add(changes, await reconcileIndex(this.#vault, this.#index));
      } else {
        for (const p of dirty) {
          if (p.toLowerCase().endsWith(".md")) {
            add(changes, await syncNote(this.#vault, this.#index, p));
          } else {
            add(changes, await reconcileIndex(this.#vault, this.#index, { folder: p }));
          }
        }
      }
    } catch (err) {
      this.#onError(err);
    } finally {
      this.#busy = false;
    }
    if (changes.upserted.length > 0 || changes.removed.length > 0) this.#onChange(changes);
  }
}

function add(into: IndexChanges, from: IndexChanges): void {
  into.upserted.push(...from.upserted);
  into.removed.push(...from.removed);
}
