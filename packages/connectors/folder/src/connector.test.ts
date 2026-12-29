import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { type FetchPage, fetchPageSchema } from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { FolderConnector, type FolderConnectorOptions } from "./connector.ts";
import { type FolderDocument, MAX_BYTES, readContents } from "./document.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const NOW = Date.parse("2026-01-01T00:00:00Z");

function setup(opts: Pick<FolderConnectorOptions, "limits" | "read"> = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock();
  const folder = path.join(t.dir, "papers");
  const stateDir = path.join(t.dir, "state");
  mkdirSync(folder);
  const make = () => new FolderConnector({ id: "papers", folder, stateDir, clock, ...opts });
  let connector = make();
  let cursor: string | null = null;
  const signal = new AbortController().signal;
  const fetchFrom = async (from: string | null): Promise<FetchPage> =>
    fetchPageSchema.parse(await connector.fetchSince(from, signal));
  return {
    dir: t.dir,
    clock,
    folder,
    stateDir,
    fetchFrom,
    health: () => connector.health(signal),
    restart: () => {
      connector = make();
    },
    /** `at` is minutes after the start of 2026. */
    write(file: string, contents: string | Buffer, at = 0) {
      const full = path.join(folder, file);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, contents);
      const time = new Date(NOW + at * 60_000);
      utimesSync(full, time, time);
    },
    remove: (file: string) => rmSync(path.join(folder, file), { recursive: true }),
    /** One call, going on from the last. */
    async next() {
      const page = await fetchFrom(cursor);
      cursor = page.next;
      return page;
    },
  };
}

const data = (page: FetchPage) => page.items.map((i) => i.data as FolderDocument);
const said = (page: FetchPage) => data(page).map((d) => d.path ?? "gone");

describe("FolderConnector", () => {
  it("hands over the documents once, the latest first, then only what changed", async () => {
    const s = setup();
    s.write("plan.md", "# Plan\r\n\r\nShip it.  \r\n", 1);
    s.write("deep/er/Notes.TXT", "hello", 2);
    const first = await s.next();
    expect(said(first)).toEqual(["deep/er/Notes.TXT", "plan.md"]);
    expect(first.more).toBe(false);
    const plan = first.items[1];
    expect(plan).toEqual({
      source_id: expect.stringMatching(/^document:[\w-]{43}$/),
      kind: "docs.document",
      raw: ["text"],
      occurred_at: "2026-01-01T00:01:00.000Z",
      data: {
        id: plan?.source_id.slice("document:".length),
        type: "document",
        title: "plan",
        path: "plan.md",
        text: "# Plan\n\nShip it.",
      },
    });
    expect((await s.next()).items).toEqual([]);

    s.write("plan.md", "# Plan\n\nWait.", 3);
    s.write("new.markdown", "new", 4);
    s.remove("deep");
    const second = await s.next();
    expect(said(second)).toEqual(["gone", "new.markdown", "plan.md"]);
    const goneId = data(first)[0]?.id;
    expect(second.items[0]).toEqual({
      source_id: `document:${goneId}`,
      kind: "docs.document",
      data: { id: goneId, status: "deleted" },
    });
    expect(second.items[2]?.source_id).toBe(plan?.source_id);
    expect((await s.next()).items).toEqual([]);
  });

  it("a new time alone is no change", async () => {
    const s = setup();
    s.write("a.md", "a", 1);
    await s.next();
    s.write("a.md", "a", 2);
    expect((await s.next()).items).toEqual([]);
    s.write("a.md", "b", 3);
    expect(said(await s.next())).toEqual(["a.md"]);
  });

  it("leaves out other files, hidden ones, packages, and whatever links lead to", async () => {
    const s = setup();
    for (const file of [".env", ".git/x.md", ".hidden.md", "node_modules/p/README.md", "a.docx"]) {
      s.write(file, "no");
    }
    s.write("md", "no");
    const outside = path.join(s.dir, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "private.md"), "no");
    // Junctions need no admin rights on Windows. The type is ignored elsewhere.
    symlinkSync(outside, path.join(s.folder, "linked"), "junction");
    symlinkSync(s.folder, path.join(s.folder, "round"), "junction");
    if (process.platform !== "win32") {
      symlinkSync(path.join(outside, "private.md"), path.join(s.folder, "linked.md"));
    }
    expect(await s.health()).toEqual({
      status: "ok",
      message: "no documents in the folder yet (.md, .markdown, .txt)",
    });
    s.write("yes.md", "yes");
    expect(said(await s.next())).toEqual(["yes.md"]);
    expect(await s.health()).toEqual({ status: "ok" });
  });

  it.skipIf(process.platform === "win32")("refuses a file that became a link", async () => {
    const s = setup();
    s.write("real.md", "x");
    symlinkSync(path.join(s.folder, "real.md"), path.join(s.folder, "link.md"));
    const signal = new AbortController().signal;
    await expect(readContents(s.folder, "link.md", signal)).rejects.toThrow();
  });

  it("reads the usual encodings and says what it cannot read", async () => {
    const s = setup();
    const word = `caf${String.fromCodePoint(0xe9)}`;
    const wide = Buffer.from(word, "utf16le");
    s.write("utf8.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(word)]));
    s.write("le.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), wide]));
    s.write("be.txt", Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(wide).swap16()]));
    s.write("old.txt", Buffer.from(word, "latin1"));
    s.write("picture.txt", Buffer.from([0x89, 0x50, 0, 0, 1]));
    s.write("huge.txt", Buffer.alloc(MAX_BYTES + 1, "x"));
    s.write("long.txt", "x".repeat(100_001));
    const docs = new Map(data(await s.next()).map((d) => [d.title, d]));
    for (const name of ["utf8", "le", "be", "old"]) expect(docs.get(name)?.text).toBe(word);
    expect(docs.get("picture")).toMatchObject({ text: "", unread: "not_text" });
    expect(docs.get("huge")).toMatchObject({ text: "", unread: "too_large" });
    expect(docs.get("long")?.text).toHaveLength(100_000);
    expect(docs.get("long")).toMatchObject({ text_cut: true });
    expect((await s.next()).items).toEqual([]);
  });

  it("spreads many documents and deletions over calls", async () => {
    const s = setup();
    for (let i = 0; i < 130; i++) s.write(`old/${i}.md`, `${i}`);
    const pages = [await s.next(), await s.next()];
    expect(pages.map((p) => [p.items.length, p.more])).toEqual([
      [100, true],
      [30, false],
    ]);
    expect(new Set(pages.flatMap(said)).size).toBe(130);
    s.remove("old");
    s.write("new.md", "new");
    const after = [await s.next(), await s.next()];
    expect(after.map((p) => [p.items.length, p.more])).toEqual([
      [100, true],
      [31, false],
    ]);
    expect(said(after[1] as FetchPage).at(-1)).toBe("new.md");
  });

  it("goes on with deletions when the only other change cannot be read", async () => {
    const s = setup({
      read: async (root, file, signal) => {
        if (file === "locked.md") throw new Error("locked");
        return readContents(root, file, signal);
      },
    });
    for (let i = 0; i < 101; i++) s.write(`old/${i}.md`, `${i}`);
    s.write("locked.md", "x");
    await s.next();
    await s.next();
    s.remove("old");
    expect(await s.next()).toMatchObject({ more: true });
    expect(await s.next()).toMatchObject({ items: [{}], more: false });
  });

  it("gives the same again to a caller that lost the answer, also after a restart", async () => {
    const s = setup();
    s.write("a.md", "a");
    const { next } = await s.next();
    s.write("b.md", "b");
    expect(said(await s.fetchFrom(next))).toEqual(["b.md"]);
    s.restart();
    expect(said(await s.fetchFrom(next))).toEqual(["b.md"]);
  });

  it("starts over when its memory or the cursor is damaged", async () => {
    const s = setup();
    s.write("a.md", "a");
    await s.next();
    for (const f of readdirSync(s.stateDir)) writeFileSync(path.join(s.stateDir, f), "{");
    expect(said(await s.next())).toEqual(["a.md"]);
    expect(said(await s.fetchFrom("nonsense"))).toEqual(["a.md"]);
  });

  it("remembers no text", async () => {
    const s = setup();
    s.write("a.md", "a quiet word");
    await s.next();
    const [file = ""] = readdirSync(s.stateDir);
    expect(readFileSync(path.join(s.stateDir, file), "utf8")).not.toContain("quiet");
  });

  it("a folder that is away deletes nothing", async () => {
    const s = setup();
    s.write("a.md", "a");
    await s.next();
    const away = path.join(s.dir, "away");
    renameSync(s.folder, away);
    await expect(s.next()).rejects.toThrow("the folder is not there");
    await expect(s.health()).rejects.toThrow("the folder is not there");
    writeFileSync(s.folder, "a file");
    await expect(s.next()).rejects.toThrow("the path is not a folder");
    rmSync(s.folder);
    renameSync(away, s.folder);
    expect((await s.next()).items).toEqual([]);
  });

  it("follows only so many, and does not take the rest for deleted", async () => {
    const limits = { files: 2, entries: 100 };
    const s = setup({ limits });
    s.write("b.md", "b");
    s.write("c.md", "c");
    await s.next();
    s.write("a.md", "a");
    expect(said(await s.next())).toEqual(["a.md"]);
    expect(await s.health()).toEqual({
      status: "degraded",
      message: "the folder holds too much: only 2 documents are followed",
    });
    s.remove("c.md");
    expect(said(await s.next())).toEqual(["gone"]);
    limits.entries = 1;
    expect((await s.next()).items).toEqual([]);
  });

  it("a file that cannot be read holds nothing up and comes later", async () => {
    let locked = true;
    const s = setup({
      read: async (root, file, signal) => {
        if (locked && file === "locked.md") throw new Error("locked");
        return readContents(root, file, signal);
      },
    });
    s.write("a.md", "a", 1);
    s.write("locked.md", "x", 2);
    expect(await s.next()).toMatchObject({ items: [{ data: { path: "a.md" } }], more: false });
    expect(await s.health()).toEqual({
      status: "degraded",
      message: "documents that could not be read: 1",
    });
    locked = false;
    expect(said(await s.next())).toEqual(["locked.md"]);
    expect(await s.health()).toEqual({ status: "ok" });
  });

  it("stops waiting for a read that hangs, and ends a slow call early", async () => {
    let hanging = 0;
    const s = setup({
      read: async (root, file, signal) => {
        if (!file.startsWith("cloud")) return readContents(root, file, signal);
        hanging++;
        return new Promise<never>(() => {});
      },
    });
    s.write("a.md", "a", 1);
    s.write("cloud1.md", "x", 3);
    s.write("cloud2.md", "x", 2);
    const page = s.next();
    for (const n of [1, 2]) {
      await expect.poll(() => hanging, { timeout: 10_000 }).toBe(n);
      await s.clock.tick(10_000);
    }
    expect(await page).toMatchObject({ items: [], more: true });
    // The ones that hung go last now.
    const rest = s.next();
    for (const n of [3, 4]) {
      await expect.poll(() => hanging, { timeout: 10_000 }).toBe(n);
      await s.clock.tick(10_000);
    }
    expect(await rest).toMatchObject({ items: [{ data: { path: "a.md" } }], more: false });
  });

  it("stops when the caller does", async () => {
    const s = setup();
    s.write("a.md", "a");
    const connector = new FolderConnector({ id: "x", folder: s.folder, stateDir: s.stateDir });
    await expect(connector.fetchSince(null, AbortSignal.abort())).rejects.toThrow();
    expect(() => readdirSync(s.stateDir)).toThrow();
  });
});
