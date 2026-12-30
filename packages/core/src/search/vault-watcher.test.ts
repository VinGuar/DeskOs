import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { systemClock } from "../clock.ts";
import { Vault } from "../vault/vault.ts";
import { type IndexChanges, reconcileIndex } from "./index-sync.ts";
import { NoteIndex } from "./note-index.ts";
import { nodeWatch, VaultWatcher, type WatchFn } from "./vault-watcher.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tempDir(): string {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

function write(root: string, rel: string, body: string) {
  const file = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `# ${path.basename(rel, ".md")}\n${body}\n`);
}

/** A WatchFn the test drives by hand. */
function manualWatch() {
  const state = {
    emit: (_p: string | null) => {},
    fail: (_e: unknown) => {},
    closed: false,
  };
  const watch: WatchFn = (_root, onEvent, onError) => {
    state.emit = onEvent;
    state.fail = onError;
    return {
      close: () => {
        state.closed = true;
      },
    };
  };
  return { watch, state };
}

describe("VaultWatcher (driven by hand)", () => {
  function setup(
    opts: {
      fullScanIntervalMs?: number | null;
      rescanOnStart?: boolean;
      before?: (root: string) => void;
    } = {},
  ) {
    const root = tempDir();
    opts.before?.(root);
    const vault = new Vault({ root });
    const index = new NoteIndex();
    const clock = new FakeClock();
    const { watch, state } = manualWatch();
    const changes: IndexChanges[] = [];
    const errors: unknown[] = [];
    const watcher = new VaultWatcher(vault, index, {
      clock,
      watch,
      debounceMs: 50,
      fullScanIntervalMs: opts.fullScanIntervalMs ?? null,
      rescanOnStart: opts.rescanOnStart ?? false,
      onChange: (c) => changes.push(c),
      onError: (e) => errors.push(e),
    });
    watcher.start();
    cleanups.push(() => watcher.stop());
    return { root, vault, index, clock, state, watcher, changes, errors };
  }

  it("debounces a burst of events into one batch", async () => {
    const { root, index, clock, state, watcher, changes } = setup();
    write(root, "a.md", "one");
    write(root, "b.md", "two");
    state.emit("a.md");
    await clock.tick(30);
    state.emit("b.md");
    state.emit("a.md");
    await clock.tick(30);
    expect(changes).toEqual([]); // still inside the window
    await clock.tick(30);
    await watcher.idle();
    expect(changes).toEqual([{ upserted: ["a.md", "b.md"], removed: [] }]);
    expect(index.size).toBe(2);
  });

  it("normalizes backslash paths from Windows events", async () => {
    const { root, index, state, watcher } = setup();
    write(root, "Sub/x.md", "x");
    state.emit("Sub\\x.md");
    await watcher.idle();
    expect(index.get("Sub/x.md")).toBeDefined();
  });

  it("ignores dot paths, including its own snapshot writes", async () => {
    const { root, vault, state, watcher } = setup();
    write(root, "a.md", "x");
    const read = vi.spyOn(vault, "read");
    state.emit(".deskos/index.snapshot");
    state.emit(".obsidian/workspace.json");
    state.emit(".a.md.1234.tmp");
    await watcher.idle();
    expect(read).not.toHaveBeenCalled();
  });

  it("removes a deleted note", async () => {
    const { root, index, state, watcher, changes } = setup();
    write(root, "a.md", "x");
    state.emit("a.md");
    await watcher.idle();
    rmSync(path.join(root, "a.md"));
    state.emit("a.md");
    await watcher.idle();
    expect(index.size).toBe(0);
    expect(changes.at(-1)).toEqual({ upserted: [], removed: ["a.md"] });
  });

  it("reconciles a whole subtree when a folder event arrives", async () => {
    const { root, vault, index, state, watcher } = setup();
    write(root, "Old/a.md", "x");
    write(root, "Old/Deep/b.md", "y");
    await reconcileIndex(vault, index);
    renameSync(path.join(root, "Old"), path.join(root, "New"));
    state.emit("Old");
    state.emit("New");
    await watcher.idle();
    expect(index.list().map((n) => n.path)).toEqual(["New/Deep/b.md", "New/a.md"]);
  });

  it("does a full rescan when the event has no file name", async () => {
    const { root, index, state, watcher } = setup();
    write(root, "a.md", "x");
    write(root, "Z/b.md", "y");
    state.emit(null);
    await watcher.idle();
    expect(index.size).toBe(2);
  });

  it("is not put off for ever by constant changes", async () => {
    const { root, index, clock, state } = setup();
    write(root, "a.md", "x");
    for (let ms = 0; ms < 2100; ms += 30) {
      state.emit("build.log");
      if (ms === 0) state.emit("a.md");
      await clock.tick(30);
    }
    await vi.waitFor(() => expect(index.size).toBe(1), { timeout: 10_000 });
  });

  it("scans once when very many paths changed", async () => {
    const { root, vault, index, state, watcher, changes } = setup();
    write(root, "Deep/a.md", "x");
    const walk = vi.spyOn(vault, "walk");
    for (let i = 0; i < 1000; i++) state.emit(`lib/${i}.js`);
    await watcher.idle();
    expect(walk).toHaveBeenCalledTimes(1);
    expect(index.size).toBe(1);
    expect(changes).toEqual([{ upserted: ["Deep/a.md"], removed: [] }]);
  });

  it("still scans on its interval where the folder cannot be watched", async () => {
    const root = tempDir();
    const clock = new FakeClock();
    const index = new NoteIndex();
    const errors: unknown[] = [];
    const watcher = new VaultWatcher(new Vault({ root }), index, {
      clock,
      watch: () => {
        throw new Error("ENOSPC");
      },
      rescanOnStart: false,
      onError: (e) => errors.push(e),
    });
    cleanups.push(() => watcher.stop());
    watcher.start();
    expect(errors).toHaveLength(1);
    write(root, "a.md", "x");
    await clock.tick(5 * 60_000 + 100);
    await watcher.idle();
    expect(index.size).toBe(1);
  });

  it("rescans after a watcher error, since events may be lost", async () => {
    const { root, index, state, watcher, errors } = setup();
    write(root, "a.md", "x");
    state.fail(new Error("EPERM"));
    await watcher.idle();
    expect(errors).toHaveLength(1);
    expect(index.size).toBe(1);
  });

  it("runs a periodic full scan as a backstop for dropped events", async () => {
    const { root, index, clock, watcher } = setup({ fullScanIntervalMs: 60_000 });
    write(root, "missed.md", "x");
    await clock.tick(60_000 + 50);
    await watcher.idle();
    expect(index.get("missed.md")).toBeDefined();
  });

  it("rescans on start to catch changes made before the OS watcher went live", async () => {
    const { index, state, watcher } = setup({
      rescanOnStart: true,
      before: (root) => write(root, "early.md", "x"),
    });
    await watcher.idle();
    expect(index.get("early.md")).toBeDefined();
    expect(state.closed).toBe(false);
  });

  it("stop closes the OS watcher and cancels timers", async () => {
    const { state, clock, watcher } = setup({ fullScanIntervalMs: 1000 });
    state.emit("a.md");
    await watcher.stop();
    expect(state.closed).toBe(true);
    expect(clock.pending()).toBe(0);
  });
});

describe("VaultWatcher (real file system events)", () => {
  async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000) {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /**
   * Windows refuses to rename a folder while any file inside is open, and late
   * events can still have the watcher reading one. A person would just retry.
   */
  async function renameWithRetry(from: string, to: string) {
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(from, to);
        return;
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (attempt >= 20 || (code !== "EPERM" && code !== "EBUSY")) throw err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  it("follows add, edit, delete, folder rename, and folder delete", async () => {
    const root = tempDir();
    const vault = new Vault({ root });
    const index = new NoteIndex();
    const watcher = new VaultWatcher(vault, index, {
      clock: systemClock,
      debounceMs: 30,
      fullScanIntervalMs: null,
    });
    watcher.start();
    cleanups.push(() => watcher.stop());
    await watcher.idle();

    // macOS FSEvents goes live a moment after fs.watch returns and drops events
    // before that. Write fresh probe files until one arrives through an event.
    let live = false;
    for (let n = 0; n < 40 && !live; n++) {
      write(root, `probe-${n}.md`, "probe");
      const deadline = Date.now() + 500;
      while (!live && Date.now() < deadline) {
        live = index.get(`probe-${n}.md`) !== undefined;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    expect(live).toBe(true);
    for (const n of index.list().map((note) => note.path)) rmSync(path.join(root, n));
    await waitFor(() => index.size === 0, "probe cleanup");

    write(root, "a.md", "first");
    await waitFor(() => index.search("first").length === 1, "add");

    write(root, "a.md", "second version");
    await waitFor(() => index.search("second").length === 1, "edit");
    expect(index.search("first")).toEqual([]);

    write(root, "Folder/Deep/b.md", "nested");
    await waitFor(() => index.get("Folder/Deep/b.md") !== undefined, "nested add");

    await watcher.idle();
    await renameWithRetry(path.join(root, "Folder"), path.join(root, "Moved"));
    await waitFor(
      () =>
        index.get("Moved/Deep/b.md") !== undefined && index.get("Folder/Deep/b.md") === undefined,
      "folder rename",
    );

    write(root, "Moved/Deep/c.md", "late");
    await waitFor(() => index.get("Moved/Deep/c.md") !== undefined, "add in a renamed folder");

    await watcher.idle();
    rmSync(path.join(root, "Moved"), { recursive: true, force: true, maxRetries: 10 });
    await waitFor(() => index.get("Moved/Deep/b.md") === undefined, "folder delete");

    write(root, "Moved/d.md", "back");
    await waitFor(() => index.get("Moved/d.md") !== undefined, "folder made again");
    write(root, "Moved/e.md", "back too");
    await waitFor(() => index.get("Moved/e.md") !== undefined, "add in a folder made again");
    rmSync(path.join(root, "Moved"), { recursive: true, force: true, maxRetries: 10 });

    rmSync(path.join(root, "a.md"));
    await waitFor(() => index.size === 0, "delete");

    write(root, "café 日本.md", "unicode");
    await waitFor(() => index.search("unicode").length === 1, "unicode name");
  });

  // macOS watches the whole folder at once, and `notify` leaves these out there.
  it.skipIf(process.platform === "darwin")(
    "does not watch folders that begin with a dot",
    async () => {
      const root = tempDir();
      write(root, ".deskos/old.md", "x");
      const seen: (string | null)[] = [];
      const watch = nodeWatch(
        root,
        (p) => seen.push(p),
        () => {},
      );
      cleanups.push(() => watch.close());
      write(root, ".deskos/jobs/a.md", "x");
      write(root, ".other/a.md", "x");
      write(root, "Work/a.md", "x");
      await waitFor(() => seen.some((p) => p?.startsWith("Work")), "a visible folder");
      write(root, "Work/b.md", "x");
      await waitFor(() => seen.some((p) => p?.endsWith("b.md")), "a note in it");
      expect(seen.filter((p) => p === null || p.startsWith("."))).toEqual([]);
    },
  );
});
