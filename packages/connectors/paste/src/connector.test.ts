import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fetchPageSchema } from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { holdsPastes, PasteConnector } from "./connector.ts";
import type { PasteKind } from "./item.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup(kind: PasteKind = "chat") {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock();
  const make = (as = kind) =>
    new PasteConnector({ id: "pasted", kind: as, stateDir: t.dir, clock });
  const signal = new AbortController().signal;
  const fetch = async (c: PasteConnector, cursor: string | null) =>
    fetchPageSchema.parse(await c.fetchSince(cursor, signal));
  return { clock, make, fetch, folder: path.join(t.dir, `pastes-${kind}`) };
}
const texts = (page: { items: { data?: unknown }[] }) =>
  page.items.map(({ data }) => (data as { text?: string; status?: string }).text ?? "deleted");

describe("holdsPastes", () => {
  it("is true only for a folder something was pasted into", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const dir = path.join(t.dir, "notes");
    expect(await holdsPastes(dir)).toBe(false);
    const connector = new PasteConnector({ id: "notes", kind: "email", stateDir: dir });
    expect(await holdsPastes(dir)).toBe(false);
    await connector.add({ text: "hello" });
    expect(await holdsPastes(dir)).toBe(true);
  });
});

describe("PasteConnector", () => {
  it("hands each paste over once, in order, also after a restart", async () => {
    const { make, fetch, clock } = setup();
    const c = make();
    const empty = await fetch(c, null);
    expect(empty.items).toEqual([]);
    await c.add({ text: "one" });
    await c.add({ text: "two" });
    const first = await fetch(c, empty.next);
    expect(texts(first)).toEqual(["one", "two"]);
    expect(first.items[0]?.data).toMatchObject({
      manual_source: true,
      pasted_at: new Date(clock.now()).toISOString(),
    });
    const again = make();
    expect((await fetch(again, first.next)).items).toEqual([]);
    // The clock was set back: a new paste still comes after the others.
    clock.setTime(0);
    await again.add({ text: "three" });
    expect(texts(await fetch(again, first.next))).toEqual(["three"]);
  });

  it("takes the same paste once", async () => {
    const { make, fetch } = setup();
    const c = make();
    const [a, b] = await Promise.all([c.add({ text: "hi" }), c.add({ text: " hi\r\n" })]);
    expect([a.isNew, b.isNew]).toEqual([true, false]);
    expect(b.paste).toEqual(a.paste);
    expect((await fetch(c, null)).items).toHaveLength(1);
  });

  it("deletes the text from disk, says so to the reader, and takes it back when pasted again", async () => {
    const { make, fetch, folder } = setup();
    const c = make();
    const { paste } = await c.add({ text: "a private word" });
    const { next } = await fetch(c, null);
    expect(await c.remove(paste.id)).toBe(true);
    expect(await c.remove(paste.id)).toBe(false);
    expect(await c.remove("../../elsewhere")).toBe(false);
    expect(await c.list()).toEqual([]);
    for (const f of readdirSync(folder)) {
      expect(readFileSync(path.join(folder, f), "utf8")).not.toContain("private");
    }
    const restarted = make();
    const gone = await fetch(restarted, next);
    expect(gone.items).toEqual([
      {
        source_id: `message:${paste.id}`,
        kind: "chat.message",
        data: { id: paste.id, status: "deleted" },
      },
    ]);
    expect((await restarted.add({ text: "a private word" })).isNew).toBe(true);
    expect(texts(await fetch(restarted, gone.next))).toEqual(["a private word"]);
  });

  it("hands many over in pages", async () => {
    const { make, fetch } = setup();
    const c = make();
    for (let i = 0; i < 101; i++) await c.add({ text: `n${i}` });
    const first = await fetch(c, null);
    expect(first).toMatchObject({ more: true });
    expect(first.items).toHaveLength(100);
    const second = await fetch(c, first.next);
    expect(second.more).toBe(false);
    expect(texts(second)).toEqual(["n100"]);
  });

  it("lists the latest first, by their beginnings", async () => {
    const { make } = setup("email");
    const c = make();
    await c.add({ text: "old", subject: "First" });
    await c.add({
      text: `${"word ".repeat(100)}`,
      from: "Sam <sam@example.com>",
      at: "2026-12-22T10:00:00+01:00",
    });
    const list = await c.list();
    expect(list).toMatchObject([
      { from: "Sam <sam@example.com>", occurred_at: "2026-12-22T09:00:00.000Z" },
      { subject: "First", snippet: "old" },
    ]);
    expect(list[0]?.snippet.length).toBeLessThanOrEqual(200);
  });

  it.each(["nonsense", '{"v":2}', JSON.stringify({ v: 1, after: 9e15 })])(
    "starts over from the cursor %s",
    async (cursor) => {
      const { make, fetch } = setup();
      const c = make();
      await c.add({ text: "hi" });
      const page = await fetch(c, cursor);
      expect(texts(page)).toEqual(["hi"]);
      expect((await fetch(c, page.next)).items).toEqual([]);
    },
  );

  it("goes on when what it kept was wiped", async () => {
    const { make, fetch, folder, clock } = setup();
    const c = make();
    await c.add({ text: "before" });
    const { next } = await fetch(c, null);
    rmSync(folder, { recursive: true });
    clock.advance(1000);
    const fresh = make();
    await fresh.add({ text: "after" });
    expect(texts(await fetch(fresh, next))).toEqual(["after"]);
  });

  it("reports damaged records and hands the others over", async () => {
    const { make, fetch, folder } = setup();
    expect(await make().health()).toEqual({ status: "ok", message: "nothing pasted yet" });
    const { paste } = await make().add({ text: "broken" });
    await make().add({ text: "whole" });
    writeFileSync(path.join(folder, `${paste.id}.json`), "{");
    const c = make();
    expect(texts(await fetch(c, null))).toEqual(["whole"]);
    expect(await c.health()).toEqual({
      status: "degraded",
      message: "pastes that could not be read: 1",
    });
    // Pasting it again repairs it.
    await c.add({ text: "broken" });
    expect(await c.health()).toEqual({ status: "ok" });
  });

  it("keeps the kinds apart when the config changes", async () => {
    const { make, fetch } = setup("email");
    await make().add({ text: "mail" });
    expect((await fetch(make("chat"), null)).items).toEqual([]);
  });
});
