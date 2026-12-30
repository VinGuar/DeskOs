import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_TERMINAL_RECORDS, TerminalHistory, type TerminalHistoryOptions } from "./history.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const DAY = 86_400_000;

function setup(opts: Partial<TerminalHistoryOptions> = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const folder = path.join(t.dir, "work space");
  const internalDir = path.join(folder, ".deskos");
  mkdirSync(path.join(folder, "apps", "web"), { recursive: true });
  const clock = new FakeClock();
  const errors: unknown[] = [];
  const make = (more: Partial<TerminalHistoryOptions> = {}) => {
    const h = new TerminalHistory({
      internalDir,
      workspaceId: "ws",
      folder,
      clock,
      onError: (e) => errors.push(e),
      ...opts,
      ...more,
    });
    cleanups.push(() => h.stop());
    return h;
  };
  const dir = path.join(internalDir, "terminal");
  return { outside: t.dir, folder, dir, clock, errors, make, history: make() };
}

describe("TerminalHistory", () => {
  it("names the folder the same when the shell came by a link", async () => {
    const s = setup();
    const link = path.join(s.outside, "link");
    try {
      symlinkSync(s.folder, link, "junction");
    } catch {
      return; // Links not permitted for this user: nothing to test.
    }
    const cwd = path.join(link, "apps", "web");
    expect((await s.history.add({ command: "ls", cwd }))?.folder).toBe("apps/web");
    const configured = s.make({ folder: link });
    const real = path.join(s.folder, "apps");
    expect((await configured.add({ command: "ls", cwd: real }))?.folder).toBe("apps");
  });

  it("keeps a command with where it ran and how it ended, the latest first", async () => {
    const s = setup();
    await s.history.add({ command: "ls", cwd: s.folder });
    await s.clock.tick(1000);
    const cwd = path.join(s.folder, "apps", "web");
    await s.history.add({
      command: "pnpm  test\n--run",
      cwd,
      checkout: "topic",
      exitCode: 1,
      output: "one\n\n\n\ntwo  \n",
    });
    expect(await s.make().list()).toEqual([
      {
        id: expect.any(String),
        workspace_id: "ws",
        command: "pnpm test --run",
        folder: "apps/web",
        checkout: "topic",
        exit_code: 1,
        output: "one\n\ntwo",
        ended_at: new Date(s.clock.now()).toISOString(),
      },
      expect.objectContaining({
        command: "ls",
        folder: "",
        checkout: null,
        exit_code: null,
        output: null,
      }),
    ]);
  });

  it("keeps nothing from elsewhere, nothing typed with a space in front, and nothing empty", async () => {
    const s = setup();
    expect(await s.history.add({ command: "ls", cwd: s.outside })).toBeNull();
    expect(await s.history.add({ command: "ls", cwd: "apps" })).toBeNull();
    expect(await s.history.add({ command: " ls", cwd: s.folder })).toBeNull();
    expect(await s.history.add({ command: "", cwd: s.folder })).toBeNull();
    expect(await s.history.list()).toEqual([]);
  });

  it("writes no secret to disk (F3 AC4)", async () => {
    const s = setup();
    const pw = "Hu7".repeat(3);
    const key = `gh${"p_"}${"a1B2".repeat(9)}`;
    await s.history.add({
      command: `tool --password ${pw}`,
      cwd: s.folder,
      checkout: key,
      output: `no luck with ${pw}\n${key}`,
    });
    const files = readdirSync(s.dir);
    expect(files).toHaveLength(1);
    const stored = JSON.parse(readFileSync(path.join(s.dir, files[0] as string), "utf8"));
    expect(stored).toMatchObject({
      command: "tool --password [redacted]",
      checkout: "[redacted]",
      output: "no luck with [redacted]\n[redacted]",
    });
  });

  it("cuts long ones after redacting", async () => {
    const s = setup();
    const r = await s.history.add({
      command: "word ".repeat(1000),
      cwd: s.folder,
      output: "a line\n".repeat(5000),
    });
    expect(r?.command).toHaveLength(1000);
    expect(r?.output?.length).toBeLessThanOrEqual(4000);
    expect(r?.output?.startsWith("a line\n")).toBe(true);
  });

  it("deletes what is too old, also files it cannot read", async () => {
    const s = setup({ keepDays: 2 });
    await s.history.add({ command: "old", cwd: s.folder });
    const [name] = readdirSync(s.dir) as [string];
    writeFileSync(path.join(s.dir, name.replace(".json", "x.json")), "{");
    writeFileSync(path.join(s.dir, "odd.json"), "{}");
    expect(await s.history.list()).toHaveLength(1);
    expect(s.errors).toHaveLength(1);
    expect(readdirSync(s.dir)).not.toContain("odd.json");
    await s.clock.tick(DAY);
    await s.history.add({ command: "new", cwd: s.folder });
    await s.clock.tick(DAY + 1);
    expect(await s.history.list()).toMatchObject([{ command: "new" }]);
    expect(readdirSync(s.dir)).toHaveLength(1);
  });

  it("keeps the latest when there are too many", async () => {
    const s = setup();
    await s.history.add({ command: "first", cwd: s.folder });
    const [name] = readdirSync(s.dir) as [string];
    const text = readFileSync(path.join(s.dir, name), "utf8");
    const at = s.clock.now();
    for (let i = 1; i <= MAX_TERMINAL_RECORDS; i++)
      writeFileSync(path.join(s.dir, `${String(at + i).padStart(14, "0")}-aa.json`), text);
    expect(await s.history.list()).toHaveLength(MAX_TERMINAL_RECORDS);
    expect(readdirSync(s.dir)).not.toContain(name);
  });

  it("shows no other workspace's records", async () => {
    const s = setup();
    await s.make({ workspaceId: "other" }).add({ command: "ls", cwd: s.folder });
    expect(await s.history.list()).toEqual([]);
  });

  it("tells of commands another process wrote, and of ones that went, until stopped", async () => {
    const s = setup({ pollMs: 1000, keepDays: 1 });
    let heard = 0;
    s.history.subscribe(() => {
      throw new Error("a bad listener");
    });
    const off = s.history.subscribe(() => heard++);
    await s.history.start();
    await s.history.start();
    const look = async (ms: number, times: number) => {
      await s.clock.tick(ms);
      await expect.poll(() => heard, { timeout: 10_000 }).toBe(times);
    };
    await s.make().add({ command: "ls", cwd: s.folder });
    await look(1000, 1);
    expect(s.errors).toHaveLength(1);
    await s.make().clear();
    await look(1000, 2);
    off();
    await s.make().add({ command: "ls", cwd: s.folder });
    await s.clock.tick(1000);
    await s.history.stop();
    expect(heard).toBe(2);
  });

  it("clears everything and says how much", async () => {
    const s = setup();
    expect(await s.history.clear()).toBe(0);
    await s.history.add({ command: "ls", cwd: s.folder });
    expect(await s.history.clear()).toBe(1);
    expect(readdirSync(s.dir)).toEqual([]);
  });
});
