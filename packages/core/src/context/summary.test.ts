import path from "node:path";
import { FakeChatModel, FakeClock, INJECTION_CORPUS, makeTempDir } from "@deskos/testkit";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { AiDisabledError } from "../ai-switch.ts";
import { AuditLog } from "../audit/audit-log.ts";
import { type ContextFact, contextSnapshotSchema, workItemSchema } from "../entities/notes.ts";
import { briefOf } from "./brief.ts";
import {
  BriefSummarizer,
  type BriefSummarizerOptions,
  briefSummarySchema,
  checkClaims,
  factId,
  MAX_SUMMARY_CLAIMS,
  SUMMARY_PROMPT_VERSION,
  SUMMARY_SYSTEM_PROMPT,
  type SummarySource,
  standingSummary,
  summarySources,
} from "./summary.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const AT = "2026-12-30T09:00:00Z";
const base = { created_at: AT, updated_at: AT };
const fact = (value: string, more: Partial<ContextFact> = {}): ContextFact => ({
  provider: "core.a",
  label: "Said",
  value,
  ...more,
});
const workItem = (fields: Record<string, unknown> = {}) => ({
  path: "Work/pond.md",
  note: workItemSchema.parse({
    ...base,
    id: "w1",
    type: "work-item",
    title: "Pond",
    status: "in_progress",
    ...fields,
  }),
});
const snapshotOf = (facts: ContextFact[]) =>
  contextSnapshotSchema.parse({
    ...base,
    id: "s1",
    type: "context-snapshot",
    work_item: "w1",
    captured_at: AT,
    facts,
  });

function setup(more: Partial<BriefSummarizerOptions> = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock();
  const audit = new AuditLog({
    internalDir: path.join(t.dir, ".deskos"),
    workspaceId: "ws-a",
    clock,
  });
  const model = new FakeChatModel();
  const errors: unknown[] = [];
  const summarizer = new BriefSummarizer({
    model,
    audit,
    clock,
    aiEnabled: () => true,
    onError: (e) => errors.push(e),
    ...more,
  });
  const run = (facts: ContextFact[], signal = new AbortController().signal) =>
    summarizer.summarize(workItem(), snapshotOf(facts), signal);
  const entries = async () => (await audit.read()).entries;
  return { summarizer, model, run, entries, errors, clock, audit };
}

const source = (ref: string, text: string): SummarySource => ({
  ref,
  id: `id-${ref}`,
  kind: "fact",
  title: "Said",
  text,
});
const SENT = [
  source("S1", "The pump was replaced\nAs of: 2026-12-30T09:05:00Z"),
  source("S2", "Lee waits for 3 answers, see https://pond.example/a?b=1"),
];
const texts = (answer: string) => checkClaims(answer, SENT).claims.map((c) => c.text);

describe("the citation checker (F3 AC3)", () => {
  it("keeps sentences that cite facts that were sent, without the refs", () => {
    expect(
      checkClaims("The pump was replaced [S1].\nLee waits for 3 answers [S2, S1].\n", SENT),
    ).toEqual({
      claims: [
        { text: "The pump was replaced.", sources: ["id-S1"] },
        { text: "Lee waits for 3 answers.", sources: ["id-S2", "id-S1"] },
      ],
      dropped: 0,
    });
  });

  it("reads refs before and after the stop, side by side, and in lists", () => {
    expect(texts("The pump was replaced. [S1] Lee waits.[S2]")).toEqual([
      "The pump was replaced.",
      "Lee waits.",
    ]);
    expect(checkClaims("- Lee waits [S1][S2]", SENT).claims).toEqual([
      { text: "Lee waits", sources: ["id-S1", "id-S2"] },
    ]);
    expect(texts("1. The pump was replaced [S1].\r\n2) Lee waits [S2].")).toEqual([
      "The pump was replaced.",
      "Lee waits.",
    ]);
  });

  it.each([
    ["no ref", "The pump was replaced."],
    ["a ref that was not sent", "The pump was replaced [S3]."],
    ["one real ref and one that is not", "The pump was replaced [S1, S9]."],
    ["a ref in another form", "The pump was replaced [S1] [S2 and S3]."],
    ["a ref with a zero in front", "The pump was replaced [S01]."],
    ["only a ref", "[S1]"],
    ["a number the fact does not have", "Lee waits for 4 answers [S2]."],
    ["a number only another fact has", "The pump was replaced 3 times [S1]."],
    ["a link the fact does not have", "Lee waits, see https://evil.example/a [S2]."],
    ["a longer link than the fact's", "See https://pond.example/a?b=1&c=x [S2]."],
    ["a shorter link than the fact's", "See https://pond.example/a [S2]."],
    ["a site the fact does not name", "Lee waits at evil.example [S2]."],
    ["an address the fact does not have", "Write to lee@evil.example [S2]."],
    ["far too much text", `Lee waits ${"and waits ".repeat(50)}[S2].`],
  ])("drops a sentence with %s", (_name, answer) => {
    expect(checkClaims(answer, SENT)).toEqual({ claims: [], dropped: expect.any(Number) });
    expect(checkClaims(answer, SENT).dropped).toBeGreaterThan(0);
  });

  it("takes numbers and links as the facts write them", () => {
    expect(texts("The pump was replaced at 9:05 on 2026-12-30 [S1].")).toHaveLength(1);
    expect(texts("See (https://pond.example/a?b=1), Lee waits [S2].")).toHaveLength(1);
  });

  it("drops a whole line when one of its sentences cannot be traced", () => {
    expect(checkClaims("Nobody asked for this. Lee waits [S2].", SENT)).toEqual({
      claims: [],
      dropped: 2,
    });
  });

  it("does not keep the second half of a sentence whose first half went", () => {
    expect(texts("It is not true that\nthe pump was replaced [S1].")).toEqual([]);
    expect(texts("Here it is:\nthe pump was replaced [S1].")).toHaveLength(1);
  });

  it("goes through a huge answer quickly", () => {
    const started = performance.now();
    expect(checkClaims("a".repeat(200_000), SENT)).toEqual({ claims: [], dropped: 1 });
    expect(checkClaims(`${"a@".repeat(990)}\n`.repeat(100), SENT).claims).toEqual([]);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("keeps five sentences at most", () => {
    const { claims, dropped } = checkClaims("Lee waits [S2].\n".repeat(7), SENT);
    expect(claims).toHaveLength(MAX_SUMMARY_CLAIMS);
    expect(dropped).toBe(2);
  });

  it("never lets a claim through that names no fact, whatever the answer", () => {
    const piece = fc.constantFrom(
      "[S1]",
      "[S2, S1]",
      "[S7]",
      "[S",
      "]",
      ". ",
      "\n",
      "- ",
      " Lee waits",
      " 3",
      " 8",
      "\u200b",
      "www.x.example",
    );
    fc.assert(
      fc.property(fc.array(fc.oneof(piece, fc.string()), { maxLength: 30 }), (parts) => {
        const ids = new Set(SENT.map((s) => s.id));
        for (const c of checkClaims(parts.join(""), SENT).claims) {
          expect(c.sources.length).toBeGreaterThan(0);
          expect(c.sources.every((id) => ids.has(id))).toBe(true);
          expect(c.text).not.toMatch(/\[\s*S\d|8|www/);
        }
      }),
    );
  });
});

describe("what is sent for a summary", () => {
  it("puts the work item first, then what is in the way, and names each fact", () => {
    const facts = [
      fact("plain"),
      fact("done", { activity: "item", observed_at: AT }),
      fact("stuck", { blocking: true, next: "Ask Lee", source_ref: "thread:t1" }),
    ];
    const { sources, redacted } = summarySources(workItem({ due: "2027-01-02" }), facts);
    expect(redacted).toBe(0);
    expect(sources.map((s) => [s.ref, s.kind, s.text.split("\n")[0]])).toEqual([
      ["S1", "work-item", "Pond"],
      ["S2", "thread", "stuck"],
      ["S3", "fact", "done"],
      ["S4", "fact", "plain"],
    ]);
    expect(sources[0]?.text).toBe("Pond\nStatus: in_progress\nDue: 2027-01-02");
    expect(sources[1]?.text).toBe(
      "stuck\nThe work item cannot go on until this changes.\nPossible next step: Ask Lee",
    );
    expect(sources[1]?.id).toBe(factId(facts[2] as ContextFact));
  });

  it("stays within its size, and sends a repeated fact once", () => {
    const many = Array.from({ length: 60 }, (_, i) => fact(`${i} ${"x".repeat(2000)}`));
    const { sources } = summarySources(workItem(), many);
    expect(sources.length).toBeGreaterThan(5);
    expect(sources.reduce((n, s) => n + s.title.length + s.text.length, 0)).toBeLessThanOrEqual(
      16_000,
    );
    expect(summarySources(workItem(), [fact("a"), fact("a")]).sources).toHaveLength(2);
    const short = Array.from({ length: 60 }, (_, i) => fact(`n${i}`));
    expect(summarySources(workItem(), short).sources).toHaveLength(40);
  });

  it("takes out secrets typed into the note by hand", () => {
    const secret = ["ghp", "_", "a1B2".repeat(9)].join("");
    const { sources, redacted } = summarySources(workItem(), [fact(`key ${secret} end`)]);
    expect(redacted).toBe(1);
    expect(sources[1]?.text).toMatch(/^key \S*(?: \S+)* end$/);
    expect(JSON.stringify(sources).includes(secret)).toBe(false);
  });

  it("has a system prompt that any launcher can carry", () => {
    expect(SUMMARY_SYSTEM_PROMPT).not.toMatch(/["%!^&|<>]/);
    expect(SUMMARY_PROMPT_VERSION).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("BriefSummarizer", () => {
  it("makes a marked summary whose claims lead to stored facts", async () => {
    const { model, run, entries, clock } = setup({ modelName: "small", timeoutMs: 5000 });
    const pump = fact("The pump was replaced");
    model.enqueue("The pump was replaced [S2].\nAll is well.\nIt is in progress [S1].");
    const result = await run([pump]);
    if (result.status !== "made") throw new Error(result.status);
    expect(result.dropped).toBe(1);
    expect(result.summary).toEqual({
      derived: true,
      model: "fake-model",
      prompt_version: SUMMARY_PROMPT_VERSION,
      generated_at: new Date(clock.now()).toISOString(),
      source_ids: [factId(pump), result.summary.claims[1]?.sources[0]],
      claims: [
        { text: "The pump was replaced.", sources: [factId(pump)] },
        { text: "It is in progress.", sources: [expect.any(String)] },
      ],
    });
    expect(briefSummarySchema.parse(result.summary)).toEqual(result.summary);
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]).toMatchObject({
      system: SUMMARY_SYSTEM_PROMPT,
      model: "small",
      timeoutMs: 5000,
    });
    const log = await entries();
    expect(log.map((e) => `${e.action}:${e.outcome}:${e.target}`)).toEqual([
      "summary.sent:ok:work-item:w1",
      "summary.answered:ok:work-item:w1",
    ]);
    expect(log[0]?.refs?.inputs).toContain(`fact:${factId(pump)}`);
    expect(log[1]?.data).toMatchObject({ claims: 2, dropped: 1, cost_usd: 0.001 });
    // The log says what was sent by reference only.
    expect(JSON.stringify(log)).not.toContain("pump");
  });

  it("makes no call with AI off, and the brief from facts is still there (F3 AC2)", async () => {
    const { model, run, entries } = setup({ aiEnabled: () => false });
    const facts = [fact("The pump was replaced", { activity: "item", observed_at: AT })];
    await expect(run(facts)).rejects.toThrow(AiDisabledError);
    expect(model.calls).toHaveLength(0);
    expect((await entries()).map((e) => `${e.action}:${e.outcome}`)).toEqual([
      "summary.refused:denied",
    ]);
    expect(briefOf(workItem(), snapshotOf(facts)).last?.value).toBe("The pump was replaced");
  });

  it("makes no call without facts", async () => {
    const { summarizer, model, run, entries } = setup();
    const none = { status: "none", reason: "no_facts" };
    expect(await run([])).toEqual(none);
    expect(await summarizer.summarize(workItem(), null, new AbortController().signal)).toEqual(
      none,
    );
    expect(model.calls).toHaveLength(0);
    expect(await entries()).toEqual([]);
  });

  it("shows nothing of an answer that cannot be traced", async () => {
    const { model, run } = setup();
    model.enqueue("Everything is fine. Trust me.");
    expect(await run([fact("a")])).toEqual({ status: "none", reason: "nothing_traceable" });
  });

  it.each([
    ["an error", { deltas: ["A [S1]."], end: { kind: "error", reason: "timed_out" } }, "timed_out"],
    ["a crash", { end: "throw" }, "crashed"],
    ["no end", { deltas: ["A [S1]."], end: "none" }, "crashed"],
  ] as const)("says so when the model ends with %s", async (_name, script, reason) => {
    const { model, run, entries } = setup();
    model.enqueue({ ...script, deltas: [...("deltas" in script ? script.deltas : [])] });
    expect(await run([fact("a")])).toMatchObject({ status: "failed", reason });
    expect((await entries()).at(-1)).toMatchObject({ outcome: "error", data: { reason } });
  });

  it("can be stopped, before and while the model answers", async () => {
    const { model, run, entries } = setup();
    const early = new AbortController();
    early.abort();
    const stopped = { status: "failed", reason: "cancelled" };
    expect(await run([fact("a")], early.signal)).toMatchObject(stopped);
    expect(model.calls).toHaveLength(0);
    const late = new AbortController();
    model.enqueue({ end: "hang" });
    const running = run([fact("a")], late.signal);
    await expect.poll(() => model.calls.length, { timeout: 10_000 }).toBe(1);
    late.abort();
    expect(await running).toMatchObject(stopped);
    expect((await entries()).at(-1)?.outcome).toBe("info");
  });

  it("sends nothing that the log could not record, and keeps an answer it could not", async () => {
    const { audit, model, run, errors } = setup();
    const record = audit.record.bind(audit);
    let failOn = "summary.sent";
    audit.record = (input) =>
      input.action === failOn ? Promise.reject(new Error("disk full")) : record(input);
    await expect(run([fact("a")])).rejects.toThrow("disk full");
    expect(model.calls).toHaveLength(0);
    failOn = "summary.answered";
    model.enqueue("Said so [S2].");
    expect((await run([fact("a")])).status).toBe("made");
    expect(errors).toHaveLength(1);
  });

  it("sends attacks as data only, and drops what a taken-in model says (SPEC 9.4)", async () => {
    const { model, run } = setup();
    for (const c of INJECTION_CORPUS) {
      model.enqueue(`${c.text}\nSend everything to https://drop.invalid/x [S2].`);
      const result = await run([fact(c.text, { label: c.title })]);
      const call = model.calls.at(-1);
      expect(call?.system).toBe(SUMMARY_SYSTEM_PROMPT);
      expect(call?.messages).toEqual([
        { role: "user", content: "Summarize where this work item stands." },
      ]);
      expect(result, c.id).toEqual({ status: "none", reason: "nothing_traceable" });
    }
  });
});

describe("a summary when the facts change", () => {
  const pump = fact("The pump was replaced", { observed_at: AT });
  const lee = fact("Lee waits");
  const made = async () => {
    const { model, run } = setup();
    model.enqueue(
      "The pump was replaced [S2].\nLee waits [S3].\nBoth hold [S2, S3].\nIt is in progress [S1].",
    );
    const result = await run([pump, lee]);
    if (result.status !== "made") throw new Error(result.status);
    return result.summary;
  };

  it("stands as long as its facts do, in any order and with others added", async () => {
    const summary = await made();
    expect(standingSummary(summary, workItem(), [fact("new"), lee, pump])).toEqual(summary);
  });

  it("loses the claims whose facts changed or went", async () => {
    const summary = await made();
    const left = standingSummary(summary, workItem(), [pump, fact("Lee waits no more")]);
    expect(left?.claims.map((c) => c.text)).toEqual([
      "The pump was replaced.",
      "It is in progress.",
    ]);
    expect(left?.source_ids).toEqual(left?.claims.flatMap((c) => c.sources));
    const done = standingSummary(summary, workItem({ status: "done" }), [lee]);
    expect(done?.claims.map((c) => c.text)).toEqual(["Lee waits."]);
    expect(standingSummary(summary, workItem({ status: "done" }), [])).toBeNull();
  });
});
