import { writeFileSync } from "node:fs";
import path from "node:path";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ContextFact,
  contextSnapshotSchema,
  registerCoreNoteTypes,
  workItemSchema,
} from "../entities/notes.ts";
import { reconcileIndex } from "../search/index-sync.ts";
import { NoteIndex } from "../search/note-index.ts";
import { NoteSchemaRegistry } from "../vault/schema.ts";
import { Vault } from "../vault/vault.ts";
import { type Brief, briefOf, listWorkItems, readBrief } from "./brief.ts";
import { factId, workItemFact } from "./summary.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const at = (hour: number) => `2026-12-30T${String(hour).padStart(2, "0")}:00:00Z`;
const base = { created_at: at(0), updated_at: at(0) };

const fact = (value: string, more: Partial<ContextFact> = {}): ContextFact => ({
  provider: "core.a",
  label: "Said",
  value,
  ...more,
});

function brief(facts: ContextFact[], fields: Record<string, unknown> = {}): Brief {
  const note = workItemSchema.parse({
    ...base,
    id: "w1",
    type: "work-item",
    title: "Pond",
    status: "in_progress",
    ...fields,
  });
  const snapshot = contextSnapshotSchema.parse({
    ...base,
    id: "s1",
    type: "context-snapshot",
    work_item: "w1",
    captured_at: at(9),
    facts,
  });
  return briefOf({ path: "Work/pond.md", note }, snapshot);
}
const values = (b: Brief) => ({
  last: b.last?.value ?? null,
  state: b.state.map((f) => f.value),
  blocking: b.blocking.map((f) => f.value),
  next: b.next && [b.next.text, b.next.because.value],
});

describe("a brief from facts alone", () => {
  it("puts each fact where it answers something, and leaves none out", () => {
    const b = brief([
      fact("older work", { activity: "item", observed_at: at(5) }),
      fact("a message", { observed_at: at(8) }),
      fact("tidy up", { next: "Tidy up" }),
      fact("waiting for Kim", { blocking: true }),
      fact("latest work", { activity: "item", observed_at: "2026-12-30T08:00:00+02:00" }),
      fact("broken", { blocking: true, next: "Mend it" }),
      fact("elsewhere", { activity: "workspace", observed_at: at(8) }),
    ]);
    expect(values(b)).toEqual({
      last: "latest work",
      state: ["older work", "a message", "tidy up", "elsewhere"],
      blocking: ["waiting for Kim", "broken"],
      // What is in the way comes before what is only untidy.
      next: ["Mend it", "broken"],
    });
  });

  it("shows work in the workspace when none is known to be the item's", () => {
    const b = brief([
      fact("no time", { activity: "item" }),
      fact("a command", { activity: "workspace", observed_at: at(3) }),
    ]);
    expect(values(b)).toMatchObject({ last: "a command", state: ["no time"], next: null });
  });

  it("keeps a fact that is both the last thing done and in the way in both places", () => {
    const b = brief([fact("job", { activity: "item", observed_at: at(3), blocking: true })]);
    expect(values(b)).toEqual({ last: "job", state: [], blocking: ["job"], next: null });
  });

  it("asks nothing of the owner for finished work", () => {
    const facts = [fact("broken", { blocking: true, next: "Mend it" })];
    for (const status of ["done", "cancelled"])
      expect(values(brief(facts, { status }))).toEqual({
        last: null,
        state: ["broken"],
        blocking: [],
        next: null,
      });
  });

  it("says where each fact leads, and nothing where the note holds no such thing", () => {
    const [a, b] = brief([
      fact("x", { source_ref: "email:mail/1:2", occurs_at: "2026-12-31" }),
      fact("y", { source_ref: "typed by hand" }),
    ]).state;
    expect(a).toEqual({
      provider: "core.a",
      label: "Said",
      value: "x",
      source: { kind: "email", id: "mail/1:2" },
      occurs_at: "2026-12-31",
    });
    expect(b).toEqual({ provider: "core.a", label: "Said", value: "y" });
  });
});

describe("the summary in a brief", () => {
  const note = (status: string) =>
    workItemSchema.parse({ ...base, id: "w1", type: "work-item", title: "Pond", status });
  const pump = fact("The pump was replaced", { source_ref: "note:pump.md" });
  const of = (summary: unknown, status = "open", facts = [pump]) =>
    briefOf(
      { path: "Work/pond.md", note: note(status) },
      contextSnapshotSchema.parse({
        ...base,
        id: "s1",
        type: "context-snapshot",
        work_item: "w1",
        captured_at: at(9),
        facts,
        summary,
      }),
    ).summary;
  const own = factId(workItemFact({ note: note("open") }));
  const summary = {
    derived: true,
    model: "m",
    prompt_version: "p",
    generated_at: at(9),
    source_ids: [factId(pump), own],
    claims: [
      { text: "The pump is new.", sources: [factId(pump)] },
      { text: "It is open.", sources: [own] },
    ],
  };

  it("comes with the facts each sentence cites", () => {
    expect(of(summary)).toEqual({
      model: "m",
      generated_at: at(9),
      claims: [
        {
          text: "The pump is new.",
          because: [
            {
              provider: "core.a",
              label: "Said",
              value: "The pump was replaced",
              source: { kind: "note", id: "pump.md" },
            },
          ],
        },
        {
          text: "It is open.",
          because: [expect.objectContaining({ source: { kind: "work-item", id: "w1" } })],
        },
      ],
    });
  });

  it("never says what no longer holds, also before the note was written again", () => {
    expect(of(summary, "done")?.claims.map((c) => c.text)).toEqual(["The pump is new."]);
    expect(of(summary, "done", [])).toBeNull();
  });

  it("is not there when it cannot be read, or is not marked as derived", () => {
    expect(of(undefined)).toBeNull();
    expect(of("all is well")).toBeNull();
    expect(of({ ...summary, derived: undefined })).toBeNull();
  });
});

describe("work items of a vault", () => {
  async function vault(notes: Record<string, string>) {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const schemas = new NoteSchemaRegistry();
    registerCoreNoteTypes(schemas);
    for (const [name, fields] of Object.entries(notes))
      writeFileSync(
        path.join(t.dir, name),
        `---\ncreated_at: ${at(0)}\n${fields.trim().replace(/^ +/gm, "")}\n---\n`,
      );
    const index = new NoteIndex();
    await reconcileIndex(new Vault({ root: t.dir, schemas }), index);
    return index;
  }
  const item = (id: string, status: string, hour: number) =>
    `id: ${id}\ntype: work-item\ntitle: ${id}\nstatus: ${status}\nupdated_at: ${at(hour)}`;

  it("lists unfinished ones first, then those changed last, each once", async () => {
    const index = await vault({
      "a.md": item("done", "done", 9),
      "b.md": item("old", "open", 1),
      "c.md": `${item("new", "open", 5)}\ndue: 2026-12-31\npriority: high\nmode: desk`,
      "d.md": item("stuck", "blocked", 1),
      "e.md": item("now", "in_progress", 1),
      "f (copy).md": item("new", "in_progress", 5),
      "g.md": "type: work-item",
    });
    const all = listWorkItems(index);
    expect(all.map((i) => i.id)).toEqual(["now", "stuck", "new", "old", "done"]);
    expect(all[2]).toEqual({
      id: "new",
      title: "new",
      status: "open",
      path: "c.md",
      due: "2026-12-31",
      priority: "high",
      mode: "desk",
    });
  });

  it("reads one's brief, by id or by a link to its note, and is empty before any facts", async () => {
    const snapshot = (of: string, value: string) =>
      `id: s-${value}\ntype: context-snapshot\nupdated_at: ${at(1)}\nwork_item: "${of}"
      captured_at: ${at(2)}\nfacts: [{ provider: core.a, label: Said, value: ${value} }]`;
    const index = await vault({
      "a.md": item("one", "open", 1),
      "b.md": item("two", "open", 1),
      "c.md": item("three", "open", 1),
      "x.md": snapshot("one", "first"),
      "y.md": snapshot("[[b]]", "second"),
    });
    expect(readBrief(index, "one")).toMatchObject({
      work_item: { id: "one", path: "a.md" },
      captured_at: at(2),
      state: [{ value: "first" }],
    });
    expect(readBrief(index, "two")?.state).toMatchObject([{ value: "second" }]);
    expect(readBrief(index, "three")).toEqual({
      work_item: { id: "three", title: "three", status: "open", path: "c.md" },
      captured_at: null,
      last: null,
      state: [],
      blocking: [],
      next: null,
      summary: null,
    });
    expect(readBrief(index, "s-first")).toBeNull();
    expect(readBrief(index, "nobody")).toBeNull();
  });
});
