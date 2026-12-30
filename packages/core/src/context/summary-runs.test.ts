import { makeTempDir } from "@deskos/testkit";
import { afterEach, expect, it } from "vitest";
import { AiDisabledError } from "../ai-switch.ts";
import { NoteRepository } from "../entities/note-repository.ts";
import { registerCoreNoteTypes, workItemSchema } from "../entities/notes.ts";
import { NoteIndex } from "../search/note-index.ts";
import { NoteSchemaRegistry } from "../vault/schema.ts";
import { Vault } from "../vault/vault.ts";
import type { BriefSummary, SummaryResult } from "./summary.ts";
import {
  NoSuchWorkItemError,
  SummaryBusyError,
  SummaryRuns,
  type SummaryRunsOptions,
} from "./summary-runs.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const summary: BriefSummary = {
  derived: true,
  model: "m",
  prompt_version: "p",
  generated_at: "2026-01-01T00:00:00.000Z",
  source_ids: ["x"],
  claims: [{ text: "It stands.", sources: ["x"] }],
};
const made: SummaryResult = { status: "made", summary, dropped: 0 };

async function setup(
  summarize: SummaryRunsOptions["summarizer"]["summarize"],
  more: Partial<SummaryRunsOptions> = {},
  aiEnabled = true,
) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const schemas = new NoteSchemaRegistry();
  registerCoreNoteTypes(schemas);
  const vault = new Vault({ root: t.dir, schemas });
  const index = new NoteIndex();
  const work = new NoteRepository(vault, index, "work-item", workItemSchema);
  const { id } = (await work.create({ title: "Pond" })).note;
  const other = (await work.create({ title: "Hall" })).note.id;
  const told: [string, boolean][] = [];
  const errors: unknown[] = [];
  const runs: SummaryRuns = new SummaryRuns({
    vault,
    index,
    summarizer: { summarize, aiEnabled },
    keep: async (_id, s) => s,
    onChange: (of) => told.push([of, runs.status(of).running]),
    onError: (e) => errors.push(e),
    ...more,
  });
  cleanups.push(() => runs.close());
  const ended = () => expect.poll(() => runs.status(id).running, { timeout: 10_000 }).toBe(false);
  return { runs, id, other, told, errors, ended };
}

/** Answers only when stopped. */
const untilStopped = (_i: unknown, _s: unknown, signal: AbortSignal) =>
  new Promise<SummaryResult>((resolve) => {
    signal.addEventListener("abort", () =>
      resolve({ status: "failed", reason: "cancelled", message: "cancelled" }),
    );
  });

it("tells when a summary begins and when it ended", async () => {
  const s = await setup(async () => made);
  await s.runs.start(s.id);
  await s.ended();
  expect(s.told).toEqual([
    [s.id, true],
    [s.id, false],
  ]);
  expect(s.runs.status(s.id)).toEqual({ running: false, problem: null });
});

it("says why there is none, until the next one begins", async () => {
  const results: SummaryResult[] = [
    { status: "none", reason: "no_facts" },
    { status: "none", reason: "nothing_traceable" },
    { status: "failed", reason: "timed_out", message: "too slow" },
    made,
  ];
  let holds = true;
  const s = await setup(async () => results.shift() ?? made, {
    keep: async (_id, x) => (holds ? x : null),
  });
  const next = async () => {
    await s.runs.start(s.id);
    expect(s.runs.status(s.id)).toEqual({ running: true, problem: null });
    await s.ended();
    return s.runs.status(s.id).problem;
  };
  expect(await next()).toEqual({ reason: "no_facts" });
  expect(await next()).toEqual({ reason: "nothing_traceable" });
  expect(await next()).toEqual({ reason: "failed", failure: "timed_out", message: "too slow" });
  expect(await next()).toBeNull();
  holds = false;
  expect(await next()).toEqual({ reason: "outdated" });
  expect(s.errors).toEqual([]);
});

it("reports a summary that could not be kept", async () => {
  const s = await setup(async () => made, { keep: () => Promise.reject(new Error("disk full")) });
  await s.runs.start(s.id);
  await s.ended();
  expect(s.runs.status(s.id).problem).toMatchObject({ reason: "failed", failure: "crashed" });
  expect(s.errors).toHaveLength(1);
});

it("makes one at a time for a work item, and stops only the one it is told to", async () => {
  const s = await setup(untilStopped);
  const [a, b] = await Promise.allSettled([s.runs.start(s.id), s.runs.start(s.id)]);
  expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
  await expect(s.runs.start(s.id)).rejects.toThrow(SummaryBusyError);
  await s.runs.start(s.other);
  expect(s.runs.cancel(s.id)).toBe(true);
  await s.ended();
  expect(s.runs.status(s.id).problem).toBeNull();
  expect(s.runs.cancel(s.id)).toBe(false);
  expect(s.runs.status(s.other).running).toBe(true);
  await s.runs.close();
  expect(s.runs.status(s.other).running).toBe(false);
  await expect(s.runs.start(s.id)).rejects.toThrow("closing");
});

it("begins nothing with AI off, or for a work item that is not there", async () => {
  const s = await setup(() => Promise.reject(new AiDisabledError("a summary")), {}, false);
  await expect(s.runs.start(s.id)).rejects.toThrow(AiDisabledError);
  await expect(s.runs.start("nobody")).rejects.toThrow(NoSuchWorkItemError);
  expect(s.told).toEqual([]);
});
