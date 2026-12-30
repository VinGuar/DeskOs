import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { JobRepository } from "../entities/jobs.ts";
import { NoteRepository } from "../entities/note-repository.ts";
import { registerCoreNoteTypes, workItemSchema } from "../entities/notes.ts";
import { reconcileIndex } from "../search/index-sync.ts";
import { NoteIndex } from "../search/note-index.ts";
import { NoteSchemaRegistry } from "../vault/schema.ts";
import { Vault } from "../vault/vault.ts";
import { type ContextQuery, queryTerms } from "./context.ts";
import { JobsContextSource, NotesContextSource, WorkItemsContextSource } from "./sources.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const signal = new AbortController().signal;
const q = (text: string, limit = 8): ContextQuery => ({ text, terms: queryTerms(text), limit });

async function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const schemas = new NoteSchemaRegistry();
  registerCoreNoteTypes(schemas);
  const clock = new FakeClock();
  let n = 0;
  const vault = new Vault({ root: t.dir, clock, schemas, newId: () => `wi-${++n}` });
  const index = new NoteIndex();
  const work = new NoteRepository(vault, index, "work-item", workItemSchema);
  const writeNote = async (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(t.dir, rel)), { recursive: true });
    writeFileSync(path.join(t.dir, rel), text);
    await reconcileIndex(vault, index);
  };
  const jobs = new JobRepository({
    internalDir: path.join(t.dir, ".deskos"),
    workspaceId: "ws",
    clock,
  });
  return { root: t.dir, vault, index, work, writeNote, jobs, clock };
}

describe("NotesContextSource", () => {
  it("finds notes by the question's words and sends their text", async () => {
    const { vault, index, writeNote } = await setup();
    await writeNote(
      "Meetings/tuesday.md",
      "# Tuesday sync\n\nDecided: billing moves to Stripe in March.\n",
    );
    await writeNote("Recipes/soup.md", "# Soup\n\nCarrots and onions.\n");
    const source = new NotesContextSource({ vault, index });
    const items = await source.search(q("What was decided about billing?"), signal);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "note",
      id: "Meetings/tuesday.md",
      title: "Tuesday sync",
      relevance: "match",
      score: 1,
    });
    expect(items[0]?.text).toContain("billing moves to Stripe");
    expect(items[0]?.text).toContain("Path: Meetings/tuesday.md");
  });

  it("returns nothing without search words, and leaves work items to their own source", async () => {
    const { vault, index, work } = await setup();
    await work.create({ title: "Billing migration" }, { body: "Move billing." });
    const source = new NotesContextSource({ vault, index });
    expect(await source.search(q("billing"), signal)).toEqual([]);
    expect(await source.search(q("what is it?"), signal)).toEqual([]);
  });

  it("leaves out snapshots, which only repeat what other sources say", async () => {
    const { vault, index, writeNote } = await setup();
    await vault.create({
      type: "context-snapshot",
      title: "Billing migration",
      fields: { work_item: "wi-1", captured_at: "2026-01-01", facts: [] },
    });
    await writeNote("billing.md", "# Billing\n\nMoves in March.\n");
    const items = await new NotesContextSource({ vault, index }).search(q("billing"), signal);
    expect(items.map((i) => i.id)).toEqual(["billing.md"]);
  });

  it("caps a long body and skips a note removed since indexing", async () => {
    const { root, vault, index, writeNote } = await setup();
    await writeNote("long.md", `# Long\n\nfalcon ${"word ".repeat(3000)}`);
    await writeNote("gone.md", "# Gone\n\nfalcon too\n");
    const { rmSync } = await import("node:fs");
    rmSync(path.join(root, "gone.md"));
    const items = await new NotesContextSource({ vault, index }).search(q("falcon"), signal);
    expect(items.map((i) => i.id)).toEqual(["long.md"]);
    expect(items[0]?.text.endsWith("[cut]")).toBe(true);
  });

  it("resolves an indexed note and nothing else", async () => {
    const { vault, index, writeNote, work } = await setup();
    await writeNote("a.md", "# A note\n");
    const w = await work.create({ title: "Task" });
    const source = new NotesContextSource({ vault, index });
    expect(await source.resolve("note", "a.md")).toEqual({
      kind: "note",
      id: "a.md",
      title: "A note",
      view: "note",
    });
    expect(await source.resolve("note", "missing.md")).toBeNull();
    expect(await source.resolve("note", w.path)).toBeNull();
    expect(await source.resolve("job", "a.md")).toBeNull();
  });
});

describe("WorkItemsContextSource", () => {
  it("sends matching work items in full and every other open one in brief", async () => {
    const { vault, index, work } = await setup();
    const billing = await work.create(
      { title: "Billing migration", status: "in_progress", due: "2026-03-01", priority: "high" },
      { body: "Move invoices to the new provider." },
    );
    const later = await work.create({ title: "Write docs" });
    const soon = await work.create({ title: "Fix login", due: "2026-01-05" });
    await work.create({ title: "Old thing", status: "done" });
    const source = new WorkItemsContextSource({ vault, index });
    const items = await source.search(q("How is the billing migration going?"), signal);
    expect(items[0]).toMatchObject({ id: billing.note.id, relevance: "match", score: 1 });
    expect(items[0]?.text).toContain("Status: in_progress");
    expect(items[0]?.text).toContain("Due: 2026-03-01");
    expect(items[0]?.text).toContain("Move invoices");
    // Background: open items only, due soonest first, never the done one, never twice.
    const recent = items.filter((i) => i.relevance === "recent");
    expect(recent.map((i) => i.title)).toEqual(["Fix login", "Write docs"]);
    expect(recent.every((i) => i.score < 0.5)).toBe(true);
    expect(recent.map((i) => i.id)).toContain(later.note.id);
    expect(recent.map((i) => i.id)).toContain(soon.note.id);
  });

  it("gives planning questions the open work even when no word matches", async () => {
    const { vault, index, work } = await setup();
    await work.create({ title: "Prepare slides", due: "2026-01-02" });
    const items = await new WorkItemsContextSource({ vault, index }).search(
      q("Plan my afternoon"),
      signal,
    );
    expect(items.map((i) => [i.title, i.relevance])).toEqual([["Prepare slides", "recent"]]);
  });

  it("resolves by entity id", async () => {
    const { vault, index, work } = await setup();
    const w = await work.create({ title: "Task" });
    const source = new WorkItemsContextSource({ vault, index });
    expect(await source.resolve("work-item", w.note.id)).toMatchObject({
      title: "Task",
      view: "work-item",
    });
    expect(await source.resolve("work-item", "nope")).toBeNull();
    expect(await source.resolve("note", w.note.id)).toBeNull();
  });
});

describe("JobsContextSource", () => {
  it("finds jobs by their title, instructions, or result, and lists the latest in brief", async () => {
    const { jobs, clock } = await setup();
    const tidy = await jobs.create({
      title: "Tidy notes",
      instructions: "Sort the inbox",
      source: "user",
    });
    await clock.tick(1000);
    const report = await jobs.create({
      title: "Weekly report",
      instructions: "Summarize the week",
      source: "user",
    });
    await jobs.update(report.id, {
      state: "review",
      last_run: {
        outcome: "success",
        finished_at: new Date(clock.now()).toISOString(),
        cost_usd: 0.2,
        turns: 3,
        result: "Wrote report.md covering the falcon launch.",
        errors: [],
      },
      changes: { files: 1, additions: 20, deletions: 0 },
      cost_total_usd: 0.2,
    });
    const source = new JobsContextSource({ jobs });
    const items = await source.search(q("What happened with the falcon launch?"));
    expect(items[0]).toMatchObject({ id: report.id, relevance: "match" });
    expect(items[0]?.text).toContain("Agent summary: Wrote report.md covering the falcon launch.");
    expect(items[0]?.text).toContain("Changes: 1 files, +20 -0");
    expect(items[0]?.text).toContain("Cost USD: 0.20");
    expect(items.slice(1).map((i) => [i.id, i.relevance])).toEqual([[tidy.id, "recent"]]);
  });

  it("resolves its own jobs only", async () => {
    const { jobs, root } = await setup();
    const job = await jobs.create({ title: "T", instructions: "I", source: "user" });
    const source = new JobsContextSource({ jobs });
    expect(await source.resolve("job", job.id)).toEqual({
      kind: "job",
      id: job.id,
      title: "T",
      view: "job",
    });
    expect(await source.resolve("job", "../x")).toBeNull();
    const other = new JobRepository({
      internalDir: path.join(root, ".deskos"),
      workspaceId: "other",
    });
    expect(await new JobsContextSource({ jobs: other }).resolve("job", job.id)).toBeNull();
    expect(await new JobsContextSource({ jobs: other }).search(q("T"))).toEqual([]);
  });
});
