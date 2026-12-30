import path from "node:path";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { type CreateJobInput, type JobPatch, JobRepository } from "../entities/jobs.ts";
import { workItemSchema } from "../entities/notes.ts";
import { EventBus } from "../events/bus.ts";
import { jobLogTopic, jobStateTopic, jobUpdatedTopic } from "../jobs/job-manager.ts";
import { JobsContextProvider } from "./jobs-provider.ts";
import type { ContextSubject } from "./provider.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const AT = "2026-12-30T09:00:00Z";
function subject(title: string, fields: Record<string, unknown> = {}, body = ""): ContextSubject {
  const item = workItemSchema.parse({
    id: "w1",
    type: "work-item",
    title,
    created_at: AT,
    updated_at: AT,
    ...fields,
  });
  return { id: "w1", title, status: item.status, path: "Work/launch-w1.md", item, body };
}

function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock(Date.parse(AT));
  const jobs = new JobRepository({
    internalDir: path.join(t.dir, ".deskos"),
    workspaceId: "ws",
    clock,
  });
  const bus = new EventBus({ clock });
  const job = async (title: string, input: Partial<CreateJobInput> = {}, patch?: JobPatch) => {
    clock.advance(1000);
    const made = await jobs.create({ title, instructions: "Do it", source: "user", ...input });
    return patch ? jobs.update(made.id, patch) : made;
  };
  return { bus, job, provider: new JobsContextProvider({ jobs, bus: bus.forWorkspace("ws") }) };
}

describe("jobs about a work item", () => {
  it("finds those linked either way, before those that share its words", async () => {
    const s = setup();
    const link = "https://example.com/items/1";
    await s.job("By field", { work_item: "w1" });
    const byId = await s.job("By its id");
    const bySandbox = await s.job("By its sandbox");
    await s.job("By wikilink", { instructions: "See [[launch-w1|the launch]]" });
    await s.job("By address", { instructions: `See ${link}.` });
    await s.job("Announce the spring launch");
    await s.job("Another item's", { work_item: "w2" });
    await s.job("Near address", { instructions: `See ${link}2` });
    await s.job("Launch something else");

    const item = subject(
      "Spring launch",
      { links: [link] },
      `Job ${byId.id}, work in x/${bySandbox.id.replaceAll("-", "").slice(0, 12)}`,
    );
    const linked = await s.provider.collect(item);
    expect(linked.map((f) => [f.label, f.value.split(":")[0]])).toEqual([
      ["Linked job", "By address"],
      ["Linked job", "By wikilink"],
      ["Linked job", "By its sandbox"],
      ["Linked job", "By its id"],
      ["Linked job", "By field"],
    ]);
    expect(linked[3]?.source_ref).toBe(`job:${byId.id}`);

    const byWords = await s.provider.collect(subject("Spring launch", { id: "w9" }));
    expect(byWords.map((f) => [f.label, f.value])).toContainEqual([
      "Related job",
      "Announce the spring launch: waiting to start",
    ]);
  });

  it("says how each one stands, unfinished ones first", async () => {
    const s = setup();
    const work_item = "w1";
    const changes = { files: 1, additions: 2, deletions: 0 };
    const test_run = {
      command: ["t"],
      outcome: "failed" as const,
      exit_code: 1,
      duration_ms: 5,
      finished_at: AT,
    };
    await s.job("One", { work_item }, { state: "review", changes, test_run });
    await s.job("Two", { work_item }, { state: "needs_input", changes: { ...changes, files: 3 } });
    await s.job("Three", { work_item }, { state: "failed", error: `no\nluck ${"x".repeat(400)}` });
    await s.job("Four", { work_item }, { state: "approved", error: "an old one" });
    const facts = await s.provider.collect(subject("X"));
    expect(facts.map((f) => f.value)).toEqual([
      "Two: waiting for your answer; 3 files changed",
      "One: waiting for your review; 1 file changed; tests failed",
      "Four: approved",
      `Three: failed; no luck ${"x".repeat(292)}`,
    ]);
    expect(facts[0]?.observed_at).toBe("2026-12-30T09:00:02.000Z");
  });

  it("says which of its jobs wait for the owner", async () => {
    const s = setup();
    const marks = async (title = "X") =>
      (await s.provider.collect(subject(title))).map((f) => [f.activity, f.blocking, f.next]);
    const work_item = "w1";
    await s.job("One", { work_item }, { state: "failed", error: "no" });
    expect(await marks()).toEqual([["item", true, "See why the job failed"]]);
    // Tried again since: the failure is history.
    await s.job("Two", { work_item }, { state: "interrupted" });
    expect(await marks()).toEqual([
      ["item", true, "Resume the job, or discard it"],
      ["item", undefined, undefined],
    ]);
    await s.job("Three", { work_item }, { state: "review" });
    await s.job("Four", { work_item }, { state: "needs_input" });
    await s.job("Five", { work_item }, { state: "running" });
    expect((await marks()).map((m) => m[2])).toEqual([
      undefined,
      "Answer the job's question",
      "Review what the job did",
      undefined,
      undefined,
    ]);
    // One that only shares its words may be about something else.
    const other = setup();
    await other.job("Clean the filter", {}, { state: "review" });
    const [alike] = await other.provider.collect(subject("Clean the filter"));
    expect(alike?.label).toBe("Related job");
    expect(alike).not.toHaveProperty("next");
    expect(alike).not.toHaveProperty("blocking");
    expect(alike).not.toHaveProperty("activity");
  });

  it("tells of changes to this workspace's jobs, not of every log line", async () => {
    const s = setup();
    let calls = 0;
    const stop = s.provider.watch(() => calls++);
    const state = { job_id: "j", from: "queued", to: "starting" };
    await s.bus.publish("ws", jobStateTopic, state);
    await s.bus.publish("ws", jobUpdatedTopic, { job_id: "j" });
    expect(calls).toBe(2);
    await s.bus.publish("ws", jobLogTopic, { job_id: "j", entry: { kind: "x", at: AT } });
    await s.bus.publish("other", jobStateTopic, state);
    stop();
    await s.bus.publish("ws", jobStateTopic, state);
    expect(calls).toBe(2);
  });
});
