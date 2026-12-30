import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { NoteRepository } from "../entities/note-repository.ts";
import {
  type ContextSnapshot,
  contextSnapshotSchema,
  registerCoreNoteTypes,
  workItemSchema,
} from "../entities/notes.ts";
import { type IndexChanges, reconcileIndex } from "../search/index-sync.ts";
import { NoteIndex } from "../search/note-index.ts";
import { NoteSchemaRegistry } from "../vault/schema.ts";
import { Vault } from "../vault/vault.ts";
import type { ContextProvider, ContextSubject, ProvidedFact } from "./provider.ts";
import { SnapshotEngine, type SnapshotEngineOptions } from "./snapshot-engine.ts";
import { type BriefSummary, factId, workItemFact } from "./summary.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Says what `facts` holds; "fail" throws. Tells its watchers when told to. */
class Source implements ContextProvider {
  readonly label = "Source";
  readonly asked: string[] = [];
  readonly watchers = new Set<() => void>();
  facts: (s: ContextSubject) => ProvidedFact[] | "fail";

  constructor(facts: (s: ContextSubject) => ProvidedFact[] | "fail") {
    this.facts = facts;
  }
  async collect(subject: ContextSubject): Promise<ProvidedFact[]> {
    this.asked.push(subject.title);
    const facts = this.facts(subject);
    if (facts === "fail") throw new Error("source is down");
    return facts;
  }
  watch(changed: () => void): () => void {
    this.watchers.add(changed);
    return () => this.watchers.delete(changed);
  }
  tell(): void {
    for (const w of this.watchers) w();
  }
}

const says = (value: string) => () => [{ label: "Said", value }];

async function setup(
  providers: { id: string; provider: ContextProvider }[],
  opts: Partial<SnapshotEngineOptions> = {},
) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const schemas = new NoteSchemaRegistry();
  registerCoreNoteTypes(schemas);
  const clock = new FakeClock();
  const vault = new Vault({ root: t.dir, clock, schemas });
  const index = new NoteIndex();
  const work = new NoteRepository(vault, index, "work-item", workItemSchema);
  const snapshots = new NoteRepository(vault, index, "context-snapshot", contextSnapshotSchema);
  const errors: unknown[] = [];
  const engine = new SnapshotEngine({
    vault,
    index,
    providers: () => providers,
    clock,
    onError: (err) => errors.push(err),
    ...opts,
  });
  cleanups.push(() => engine.stop());
  return {
    dir: t.dir,
    clock,
    vault,
    index,
    work,
    engine,
    errors,
    providers,
    snapshots: () => snapshots.list(),
    of: (id: string): ContextSnapshot | undefined =>
      snapshots.list().find((s) => s.note.work_item === id)?.note,
    values: (id: string) =>
      snapshots
        .list()
        .find((s) => s.note.work_item === id)
        ?.note.facts.map((f) => f.value),
    files: () => {
      try {
        return readdirSync(path.join(t.dir, "Context"));
      } catch {
        return [];
      }
    },
    /** What the vault watcher does after a change on disk. */
    rescan: async (): Promise<IndexChanges> => {
      const changes = await reconcileIndex(vault, index);
      engine.notesChanged(changes);
      return changes;
    },
  };
}

describe("snapshots of work items", () => {
  it("writes one note per work item, with each provider's facts and what they came from", async () => {
    const a = new Source((s) => [
      { label: "Said", value: `about ${s.title}`, source_ref: "note:a.md" },
    ]);
    const b = new Source(() => [{ label: "Next", value: "a call", occurs_at: "2026-01-02" }]);
    const s = await setup([
      { id: "core.a", provider: a },
      { id: "pack.b", provider: b },
    ]);
    const one = await s.work.create({ title: "Plan the launch" }, { body: "All of it." });
    const two = await s.work.create({ title: "Book the hall" });
    s.engine.start();
    await s.engine.idle();

    expect(s.snapshots()).toHaveLength(2);
    expect(s.of(one.note.id)).toMatchObject({
      type: "context-snapshot",
      captured_at: "2026-01-01T00:00:00.000Z",
      facts: [
        {
          provider: "core.a",
          label: "Said",
          value: "about Plan the launch",
          source_ref: "note:a.md",
        },
        { provider: "pack.b", label: "Next", value: "a call", occurs_at: "2026-01-02" },
      ],
    });
    expect(s.values(two.note.id)?.[0]).toBe("about Book the hall");
    expect(s.files().some((f) => f.startsWith("context-snapshot-plan-the-launch-"))).toBe(true);
    expect(s.errors).toEqual([]);
  });

  it("tells which work item changed, and only when one did", async () => {
    const told: (string | null)[] = [];
    const source = new Source(says("one"));
    const s = await setup([{ id: "core.a", provider: source }], {
      onChange: (id) => told.push(id),
    });
    const { note, path: at } = await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    expect(told.splice(0)).toEqual([note.id]);
    s.engine.refresh();
    await s.engine.idle();
    expect(told).toEqual([]);
    source.facts = says("two");
    source.tell();
    await s.engine.idle();
    expect(told.splice(0)).toEqual([note.id]);

    // The note itself, before any fact follows; then a plain note, which says nothing.
    s.engine.notesChanged({ upserted: [at], removed: [] });
    expect(told.splice(0)).toEqual([note.id]);
    writeFileSync(path.join(s.dir, "plain.md"), "Milk");
    await s.rescan();
    expect(told).toEqual([]);
    const other = await s.work.create({ title: "Book the hall" });
    s.engine.notesChanged({ upserted: [at, other.path], removed: [] });
    expect(told.splice(0)).toEqual([null]);
    writeFileSync(path.join(s.dir, at), "---\ntype: work-item\n---\n");
    await s.rescan();
    expect(told.splice(0)).toEqual([null]);
    rmSync(path.join(s.dir, other.path));
    await s.rescan();
    expect(told).toEqual([null]);
  });

  it("writes nothing when nobody has anything to say", async () => {
    const s = await setup([{ id: "core.a", provider: new Source(() => []) }]);
    await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    expect(s.files()).toEqual([]);
  });

  it("leaves the note alone while the facts are the same, whatever is in them", async () => {
    const odd = [
      "2026-01-01",
      "yes",
      "1.0",
      "# no: comment",
      "two\nlines: x\n  - in",
      "'quoted\" \\ text",
      "tab\there",
      "long ".repeat(60).trim(),
    ];
    const source = new Source(() => odd.map((value) => ({ label: "Said", value })));
    const s = await setup([{ id: "core.a", provider: source }]);
    const { note } = await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    expect(s.values(note.id)).toHaveLength(odd.length);
    const before = s.of(note.id);

    await s.clock.tick(60_000);
    source.tell();
    await s.engine.idle();
    expect(source.asked).toHaveLength(2);
    expect(s.of(note.id)).toEqual(before);

    source.facts = says("new");
    source.tell();
    await s.engine.idle();
    expect(s.files()).toHaveLength(1);
    expect(s.of(note.id)).toMatchObject({
      id: before?.id,
      captured_at: "2026-01-01T00:01:00.000Z",
      facts: [{ value: "new" }],
    });
  });

  it("empties the note when there is nothing to say any more", async () => {
    const source = new Source(says("something"));
    const s = await setup([{ id: "core.a", provider: source }]);
    const { note } = await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    source.facts = () => [];
    source.tell();
    await s.engine.idle();
    expect(s.values(note.id)).toEqual([]);
  });

  it("keeps the owner's own words and fields in the note", async () => {
    const source = new Source(says("one"));
    const s = await setup([{ id: "core.a", provider: source }]);
    const { note } = await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    const at = s.snapshots()[0]?.path as string;
    await s.vault.update(at, { mood: "good" }, "Ask Sam first.\n");
    source.facts = says("two");
    source.tell();
    await s.engine.idle();
    expect(s.values(note.id)).toEqual(["two"]);
    expect(await s.vault.read(at)).toMatchObject({
      frontmatter: { mood: "good" },
      body: expect.stringContaining("Ask Sam first."),
    });
  });

  it("stores no secret a provider hands over (AC4)", async () => {
    const secret = ["gh", "p_", "Ab1".repeat(12)].join("");
    const s = await setup([{ id: "core.a", provider: new Source(says(`ran with ${secret} set`)) }]);
    await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    const text = readFileSync(path.join(s.dir, "Context", s.files()[0] as string), "utf8");
    expect(text).toContain("ran with");
    expect(text).not.toContain(secret);
  });
});

describe("when it gathers", () => {
  it("waits from the first change, not the last, and stays within 30 s (AC1)", async () => {
    const source = new Source(says("one"));
    const s = await setup([{ id: "core.a", provider: source }]);
    await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    source.asked.length = 0;

    for (let i = 0; i < 9; i++) {
      source.tell();
      await s.clock.tick(1000);
    }
    expect(source.asked).toEqual([]);
    source.tell();
    await s.clock.tick(1000);
    await s.engine.idle();
    expect(source.asked).toEqual(["Plan the launch"]);
  });

  it("gathers only for the work item whose note changed", async () => {
    const source = new Source((s) => [{ label: "Said", value: s.body.trim() || "nothing" }]);
    const s = await setup([{ id: "core.a", provider: source }]);
    const one = await s.work.create({ title: "Plan the launch" });
    await s.work.create({ title: "Book the hall" });
    s.engine.start();
    await s.engine.idle();
    await s.rescan();
    await s.engine.idle();
    source.asked.length = 0;

    await s.vault.update(one.path, {}, "Now with a body.");
    await s.rescan();
    await s.engine.idle();
    expect(source.asked).toEqual(["Plan the launch"]);
    expect(s.values(one.note.id)).toEqual(["Now with a body."]);
  });

  it("gathers for all when a thread note changes, for none on a plain note or its own", async () => {
    const source = new Source(says("one"));
    const s = await setup([{ id: "core.a", provider: source }]);
    await s.work.create({ title: "Plan the launch" });
    await s.work.create({ title: "Book the hall" });
    s.engine.start();
    await s.engine.idle();
    await s.rescan();
    await s.engine.idle();
    source.asked.length = 0;

    writeFileSync(path.join(s.dir, "daily.md"), "# Today\n");
    await s.vault.update(s.snapshots()[0]?.path as string, { mood: "good" });
    expect((await s.rescan()).upserted).toHaveLength(2);
    expect(s.clock.pending()).toBe(1); // Only the regular refresh.

    await s.vault.create({
      type: "thread",
      title: "Launch talk",
      fields: { title: "Launch talk" },
    });
    await s.rescan();
    await s.engine.idle();
    expect(source.asked).toHaveLength(2);
  });

  it("gathers again by itself, as time passing changes facts too", async () => {
    let value = "soon";
    const source = new Source(() => [{ label: "Said", value }]);
    const s = await setup([{ id: "core.a", provider: source }], { refreshMs: 60_000 });
    const { note } = await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    value = "over";
    await s.clock.tick(70_000);
    await s.engine.idle();
    expect(s.values(note.id)).toEqual(["over"]);
  });

  it("takes work in progress first and one work item at a time", async () => {
    let running = 0;
    let most = 0;
    const order: string[] = [];
    const slow: ContextProvider = {
      label: "Slow",
      collect: async (subject) => {
        order.push(subject.title);
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        return [];
      },
    };
    const s = await setup([{ id: "core.a", provider: slow }]);
    await s.work.create({ title: "Aa", status: "open" });
    await s.work.create({ title: "Bb", status: "blocked" });
    await s.work.create({ title: "Cc", status: "in_progress" });
    s.engine.start();
    await s.engine.idle();
    expect(order).toEqual(["Cc", "Bb", "Aa"]);
    expect(most).toBe(1);
  });

  it("follows providers that come, and stops following those that go", async () => {
    const a = new Source(says("a"));
    const b = new Source(says("b"));
    const s = await setup([{ id: "core.a", provider: a }]);
    const { note } = await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    s.providers.splice(0, 1, { id: "pack.b", provider: b });
    s.engine.refresh();
    await s.engine.idle();
    expect(s.values(note.id)).toEqual(["b"]);
    expect([a.watchers.size, b.watchers.size]).toEqual([0, 1]);
    await s.engine.stop();
    expect(b.watchers.size).toBe(0);
    expect(s.clock.pending()).toBe(0);
  });

  it("writes nothing after it was stopped", async () => {
    let answer: (facts: ProvidedFact[]) => void = () => {};
    let asked: () => void = () => {};
    const started = new Promise<void>((r) => {
      asked = r;
    });
    const held: ContextProvider = {
      label: "Held",
      collect: () => {
        asked();
        return new Promise((r) => {
          answer = r;
        });
      },
    };
    const s = await setup([{ id: "core.a", provider: held }]);
    await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    const idle = s.engine.idle();
    await started;
    await s.engine.stop();
    answer([{ label: "Said", value: "too late" }]);
    await idle;
    expect(s.files()).toEqual([]);
    expect(s.errors).toEqual([]);
    s.engine.refresh();
    expect(s.clock.pending()).toBe(0);
  });
});

describe("providers that fail", () => {
  it("keeps what a provider said before, next to what the others say now", async () => {
    const a = new Source(says("a1"));
    const b = new Source(says("b1"));
    const s = await setup([
      { id: "core.a", provider: a },
      { id: "core.b", provider: b },
    ]);
    const { note } = await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    a.facts = () => "fail";
    b.facts = says("b2");
    b.tell();
    await s.engine.idle();
    expect(s.values(note.id)).toEqual(["a1", "b2"]);
    expect(s.errors).toHaveLength(1);
    a.facts = () => [];
    a.tell();
    await s.engine.idle();
    expect(s.values(note.id)).toEqual(["b2"]);
  });

  it("does not ask one again and again that is down, until the next gathering", async () => {
    const source = new Source(() => "fail");
    const s = await setup([{ id: "core.a", provider: source }]);
    for (let i = 0; i < 6; i++) await s.work.create({ title: `Item ${i}` });
    s.engine.start();
    await s.engine.idle();
    expect(source.asked).toHaveLength(3);
    source.facts = says("back");
    source.tell();
    await s.engine.idle();
    expect(s.snapshots()).toHaveLength(6);
  });

  it("goes on when a provider cannot be watched", async () => {
    const source = new Source(says("one"));
    source.watch = () => {
      throw new Error("no watching");
    };
    const s = await setup([{ id: "core.a", provider: source }]);
    const { note } = await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    expect(s.values(note.id)).toEqual(["one"]);
    expect(s.errors).toHaveLength(1);
  });

  it("goes on with the next work item when a note cannot be written", async () => {
    const s = await setup([{ id: "core.a", provider: new Source(says("one")) }]);
    await s.work.create({ title: "Plan the launch" });
    writeFileSync(path.join(s.dir, "Context"), "a file where the folder should be");
    s.engine.start();
    await s.engine.idle();
    expect(s.snapshots()).toEqual([]);
    expect(s.errors).toHaveLength(1);
    rmSync(path.join(s.dir, "Context"));
    s.engine.refresh();
    await s.engine.idle();
    expect(s.snapshots()).toHaveLength(1);
  });
});

describe("work that is over, and notes that are gone", () => {
  it("makes none for finished work, but keeps the one it has right", async () => {
    const source = new Source(says("one"));
    const s = await setup([{ id: "core.a", provider: source }]);
    const done = await s.work.create({ title: "Long done", status: "done" });
    const open = await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    expect(s.of(done.note.id)).toBeUndefined();

    await s.work.update(open.note.id, { status: "done" });
    source.facts = () => []; // Its message was deleted.
    source.tell();
    await s.engine.idle();
    expect(s.values(open.note.id)).toEqual([]);
  });

  it("deletes the snapshot of a work item that is gone, but not the owner's words in it", async () => {
    const s = await setup([{ id: "core.a", provider: new Source(says("one")) }]);
    const a = await s.work.create({ title: "Plan the launch" });
    const b = await s.work.create({ title: "Book the hall" });
    s.engine.start();
    await s.engine.idle();
    const kept = s.snapshots().find((n) => n.note.work_item === b.note.id)?.path as string;
    await s.vault.update(kept, {}, "Ask Sam first.\n");
    rmSync(path.join(s.dir, a.path));
    rmSync(path.join(s.dir, b.path));
    await s.rescan();
    await s.engine.idle();
    expect(s.snapshots().map((n) => [n.path, n.note.facts])).toEqual([[kept, []]]);
    expect(s.files()).toEqual([path.basename(kept)]);
  });

  it("removes a copied snapshot, and makes a deleted one again", async () => {
    const s = await setup([{ id: "core.a", provider: new Source(says("one")) }]);
    await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    const first = s.files()[0] as string;
    const folder = path.join(s.dir, "Context");
    writeFileSync(path.join(folder, `z-${first}`), readFileSync(path.join(folder, first)));
    await s.rescan();
    s.engine.refresh();
    await s.engine.idle();
    expect(s.files()).toEqual([first]);

    rmSync(path.join(folder, first));
    await s.rescan();
    await s.engine.idle();
    expect(s.files()).toHaveLength(1);
    expect(s.files()).not.toEqual([first]);
  });

  it("copes with a snapshot deleted before the index knows", async () => {
    const source = new Source(says("one"));
    const s = await setup([{ id: "core.a", provider: source }]);
    const { note } = await s.work.create({ title: "Plan the launch" });
    s.engine.start();
    await s.engine.idle();
    rmSync(path.join(s.dir, "Context"), { recursive: true });
    mkdirSync(path.join(s.dir, "Context"));
    source.tell();
    await s.engine.idle();
    expect(s.values(note.id)).toEqual(["one"]);
    expect(s.files()).toHaveLength(1);
    expect(s.errors).toEqual([]);
  });
});

describe("a summary kept with the facts", () => {
  const claims = (of: BriefSummary | null | undefined) => of?.claims.map((c) => c.text);
  async function withSummary() {
    const told: (string | null)[] = [];
    const source = new Source(says("one"));
    const other = new Source(says("two"));
    const s = await setup(
      [
        { id: "core.a", provider: source },
        { id: "core.b", provider: other },
      ],
      { onChange: (id) => told.push(id) },
    );
    const item = await s.work.create({ title: "Plan the launch" });
    const { id } = item.note;
    s.engine.start();
    await s.engine.idle();
    const ids = (s.of(id)?.facts ?? []).map(factId) as [string, string];
    const own = factId(workItemFact(item));
    const summary: BriefSummary = {
      derived: true,
      model: "m",
      prompt_version: "p",
      generated_at: "2026-01-01T00:00:00.000Z",
      source_ids: [...ids, own],
      claims: [
        { text: "First.", sources: [ids[0]] },
        { text: "Second.", sources: [ids[1]] },
        { text: "Open.", sources: [own] },
      ],
    };
    told.length = 0;
    const kept = () => s.of(id)?.summary as BriefSummary | undefined;
    const at = () => s.snapshots()[0]?.path as string;
    return { ...s, id, summary, told, source, other, kept, at };
  }

  it("stays while they are the same, and does not count as a change of theirs", async () => {
    const s = await withSummary();
    const before = s.of(s.id)?.captured_at;
    await s.clock.tick(60_000);
    expect(await s.engine.keepSummary(s.id, s.summary)).toEqual(s.summary);
    expect(s.told).toEqual([s.id]);
    s.source.tell();
    await s.engine.idle();
    expect(s.kept()).toEqual(s.summary);
    expect(s.of(s.id)?.captured_at).toBe(before);
    expect(s.told).toEqual([s.id]);
    expect((await s.vault.read(s.at())).status).toBe("entity");
  });

  it("loses what no fact says any more, on disk too, and goes when nothing is left", async () => {
    const s = await withSummary();
    await s.engine.keepSummary(s.id, s.summary);
    s.source.facts = says("changed");
    s.source.tell();
    await s.engine.idle();
    expect(claims(s.kept())).toEqual(["Second.", "Open."]);
    expect(readFileSync(path.join(s.dir, s.at()), "utf8")).not.toContain("First.");

    // The facts are the same, the work item is not.
    const { path: note } = await s.work.update(s.id, { status: "in_progress" });
    s.engine.notesChanged({ upserted: [note], removed: [] });
    await s.engine.idle();
    expect(claims(s.kept())).toEqual(["Second."]);

    s.other.facts = () => [];
    s.other.tell();
    await s.engine.idle();
    expect(s.kept()).toBeUndefined();
    expect(readFileSync(path.join(s.dir, s.at()), "utf8")).not.toContain("summary");
    expect(s.errors).toEqual([]);
  });

  it("keeps only what holds by the time it is there", async () => {
    const s = await withSummary();
    s.source.facts = says("changed");
    s.source.tell();
    await s.engine.idle();
    expect(claims(await s.engine.keepSummary(s.id, s.summary))).toEqual(["Second.", "Open."]);

    const [first] = s.summary.claims;
    const gone = { ...s.summary, claims: first ? [first] : [] };
    s.told.length = 0;
    expect(await s.engine.keepSummary(s.id, gone)).toBeNull();
    expect(claims(s.kept())).toEqual(["Second.", "Open."]);
    expect(await s.engine.keepSummary("nobody", s.summary)).toBeNull();
    expect(s.told).toEqual([]);
  });

  it("is written next to new facts, not over them, when both come at once", async () => {
    const s = await withSummary();
    for (let i = 0; i < 5; i++) {
      s.source.facts = says(`now ${i}`);
      s.source.tell();
      await Promise.all([s.engine.idle(), s.engine.keepSummary(s.id, s.summary)]);
      expect(s.values(s.id)).toEqual([`now ${i}`, "two"]);
      expect(claims(s.kept())).toEqual(["Second.", "Open."]);
    }
  });

  it("goes when it was typed over and cannot be read, without costing the facts", async () => {
    const s = await withSummary();
    await s.vault.update(s.at(), { summary: "all is well" });
    await s.rescan();
    expect(s.values(s.id)).toEqual(["one", "two"]);
    s.source.tell();
    await s.engine.idle();
    expect(s.kept()).toBeUndefined();
    expect(s.values(s.id)).toEqual(["one", "two"]);
  });

  it("goes with the facts of a work item that is gone", async () => {
    const s = await withSummary();
    await s.engine.keepSummary(s.id, s.summary);
    await s.vault.update(s.at(), {}, "Ask Sam first.\n");
    for (const { path: note } of s.work.list()) rmSync(path.join(s.dir, note));
    await s.rescan();
    await s.engine.idle();
    expect(s.snapshots()[0]?.note).toMatchObject({ facts: [] });
    expect(s.snapshots()[0]?.note.summary).toBeUndefined();
  });
});
