/** What the OS watch does when it fails, which real folders only do now and then. */
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeWatch } from "./vault-watcher.ts";

type Listener = (event: string, file: string | null) => void;
interface Fake {
  recursive: boolean;
  closed: boolean;
  say: Listener;
  fail: (err: unknown) => void;
}
const os = vi.hoisted(() => ({ watches: [] as Fake[], refuse: [] as unknown[] }));

vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  watch: (_dir: string, ...rest: unknown[]) => {
    const recursive = rest.length === 2;
    if (recursive && os.refuse.length > 0) throw os.refuse.shift();
    const fake: Fake = { recursive, closed: false, say: rest.at(-1) as Listener, fail: () => {} };
    os.watches.push(fake);
    return {
      on: (_name: string, fn: (err: unknown) => void) => {
        fake.fail = fn;
      },
      close: () => {
        fake.closed = true;
      },
    };
  },
}));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
  os.watches.length = os.refuse.length = 0;
});

const failure = (code: string) => Object.assign(new Error(code), { code });

function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  mkdirSync(path.join(t.dir, "Work"));
  const seen: (string | null)[] = [];
  const errors: unknown[] = [];
  const start = () =>
    nodeWatch(
      t.dir,
      (p) => seen.push(p),
      (e) => errors.push(e),
    );
  const tree = () => os.watches.findLast((w) => w.recursive) as Fake;
  return { dir: t.dir, seen, errors, start, tree };
}

describe.skipIf(process.platform === "darwin")("a watch that fails", () => {
  it("goes on when something below vanished while the OS looked", () => {
    const s = setup();
    s.start();
    s.tree().fail(failure("ENOENT"));
    expect(s.errors).toEqual([]);
    expect(s.seen).toEqual(["Work"]);
    expect(s.tree().closed).toBe(false);
    s.tree().say("change", "a.md");
    expect(s.seen).toEqual(["Work", "Work/a.md"]);
  });

  it("tries again when that happens at the start, but not for ever", () => {
    const s = setup();
    os.refuse.push(failure("ENOENT"), failure("ENOENT"));
    s.start();
    expect(s.errors).toEqual([]);
    expect(s.tree()).toBeDefined();
    os.refuse.push(...Array.from({ length: 10 }, () => failure("ENOENT")));
    s.start();
    expect(s.errors).toHaveLength(1);
    expect(os.refuse).toHaveLength(6);
  });

  it("reports anything else, and ends quietly with a deleted folder", () => {
    const s = setup();
    s.start();
    s.tree().fail(failure("EIO"));
    expect(s.errors).toHaveLength(1);
    expect(s.tree().closed).toBe(true);

    const watch = s.start();
    rmSync(path.join(s.dir, "Work"), { recursive: true });
    s.tree().fail(failure("EPERM"));
    expect(s.errors).toHaveLength(1);
    expect(s.seen.at(-1)).toBe("Work");
    watch.close();
    expect(os.watches.at(-2)?.closed).toBe(true);
  });
});
