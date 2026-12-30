import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { CorruptRecordError } from "../storage/json-store.ts";
import type { TriageMark } from "./feedback.ts";
import { MAX_TRIAGE_MARKS, TriageMarks } from "./marks.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const errors: unknown[] = [];
  const open = () =>
    new TriageMarks({ internalDir: t.dir, onError: (err) => void errors.push(err) });
  return { dir: path.join(t.dir, "triage-marks"), errors, open };
}

const mark = (thread: string, data: Partial<TriageMark> = {}): TriageMark => ({
  thread,
  item: `${thread}/1`,
  priority: "noise",
  was: "needs_reply",
  signals: ["question"],
  at: "2026-12-29T12:00:00.000Z",
  ...data,
});
const threads = async (marks: TriageMarks) => (await marks.all()).map((m) => m.thread).sort();

describe("TriageMarks", () => {
  it("keeps one per thread, whatever its name, over a restart", async () => {
    const { dir, open } = setup();
    const marks = open();
    expect(await marks.all()).toEqual([]);
    const odd = `mail/<${"x".repeat(300)}@../..\\example.com>`;
    await marks.put(mark(odd));
    await marks.put(mark(odd, { priority: "can_wait" }));
    await marks.put(mark("chat/a"));
    expect(readdirSync(dir)).toHaveLength(2);
    expect(await threads(open())).toEqual(["chat/a", odd]);
    expect(await open().all()).toContainEqual(mark(odd, { priority: "can_wait" }));

    expect(await marks.remove(odd)).toBe(true);
    expect(await marks.remove(odd)).toBe(false);
    expect(await threads(marks)).toEqual(["chat/a"]);
    expect(await threads(open())).toEqual(["chat/a"]);
  });

  it("passes over a broken one and says so", async () => {
    const { dir, errors, open } = setup();
    await open().put(mark("chat/a"));
    writeFileSync(path.join(dir, "broken.json"), "{");
    writeFileSync(path.join(dir, "other.json"), JSON.stringify({ thread: "chat/b" }));
    expect(await threads(open())).toEqual(["chat/a"]);
    expect(errors).toHaveLength(2);
    for (const err of errors) expect(err).toBeInstanceOf(CorruptRecordError);
  });

  it("drops the oldest past the limit, never the new one", async () => {
    const { dir, open } = setup();
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < MAX_TRIAGE_MARKS; i++) {
      const at = new Date(Date.parse("2026-12-01T00:00:00Z") + i * 1000).toISOString();
      const name = createHash("sha256").update(`chat/${i}`).digest("hex");
      writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(mark(`chat/${i}`, { at })));
    }
    const marks = open();
    // A clock set back must not lose what the owner just said.
    await marks.put(mark("chat/new", { at: "2020-01-01T00:00:00.000Z" }));
    const kept = await threads(marks);
    expect(kept).toHaveLength(MAX_TRIAGE_MARKS);
    expect(kept).toContain("chat/new");
    expect(kept).not.toContain("chat/0");
    expect(await threads(open())).toEqual(kept);
  });

  it("forgets what one connector brought in, also who it named elsewhere", async () => {
    const { open } = setup();
    const marks = open();
    await marks.put(mark("chat/a", { sender: "chat/u1" }));
    await marks.put(mark("chat2/a", { sender: "chat2/u1" }));
    await marks.put(mark("code/a", { sender: "chat/u1" }));
    await marks.forget("chat");
    for (const m of [marks, open()]) {
      expect(await threads(m)).toEqual(["chat2/a", "code/a"]);
      expect(await m.all()).toContainEqual(mark("code/a"));
      expect(await m.all()).toContainEqual(mark("chat2/a", { sender: "chat2/u1" }));
    }
  });
});
