import path from "node:path";
import {
  FakeChatModel,
  FakeClock,
  FakeConnector,
  INJECTION_CORPUS,
  makeTempDir,
} from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { AiDisabledError } from "../ai-switch.ts";
import { AuditLog } from "../audit/audit-log.ts";
import type { RawItem } from "../connectors/connector.ts";
import { ConnectorHost } from "../connectors/connector-host.ts";
import { describeChatMessage } from "../connectors/describe.ts";
import { SyncedItemStore } from "../connectors/synced-items.ts";
import type { SummarySource } from "../context/summary.ts";
import { TriageList } from "./list.ts";
import { TriageMarks } from "./marks.ts";
import { triageChatMessage } from "./notes.ts";
import {
  readSuggestion,
  SUGGESTION_PROMPT_VERSION,
  SUGGESTION_SYSTEM_PROMPT,
  suggestionSources,
  TriageSuggester,
  type TriageSuggesterOptions,
  triageSuggestionSchema,
} from "./suggest.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const NOW = Date.parse("2026-12-29T12:00:00Z");
const never = () => new AbortController().signal;

const message = (id: string, text: string, data: object = {}, at = "09:00"): RawItem => ({
  source_id: `message:${id}`,
  kind: "chat.message",
  occurred_at: `2026-12-29T${at}:00Z`,
  data: { id, from: { id: "U1", name: "Sam" }, channel: "D1", direct: true, text, ...data },
});

async function setup(
  more: Partial<TriageSuggesterOptions> & { replies?: boolean } = {},
  scripted = new FakeChatModel(),
) {
  const { replies = true, ...options } = more;
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const internalDir = path.join(t.dir, ".deskos");
  const clock = new FakeClock(NOW);
  const audit = new AuditLog({ internalDir, workspaceId: "ws", clock });
  const host = new ConnectorHost({ workspaceId: "ws", audit, clock });
  const connector = new FakeConnector({ id: "one", kind: "chat", provider: "Chat" });
  Object.assign(connector, {
    describe: (item: RawItem) =>
      describeChatMessage(item, {
        provider: "Chat",
        ...(replies ? { reply: { type: "message", target: item.source_id } } : {}),
      }),
    triage: (item: RawItem) =>
      triageChatMessage(item, { conversation: (item.data as { channel: string }).channel }),
  });
  await host.add(connector, {});
  const items = new SyncedItemStore({ internalDir, workspaceId: "ws", clock });
  const list = new TriageList({
    items,
    host,
    marks: new TriageMarks({ internalDir, clock }),
    zone: () => "UTC",
    clock,
  });
  cleanups.push(() => list.close());
  const errors: unknown[] = [];
  const suggester = new TriageSuggester({
    model: scripted,
    audit,
    items,
    host,
    clock,
    aiEnabled: () => true,
    onError: (e) => errors.push(e),
    ...options,
  });
  /** Stores the messages and gives the first item that waits. */
  const waiting = async (...messages: RawItem[]) => {
    await items.store("one", messages);
    const [first] = await list.read();
    if (!first) throw new Error("nothing waits");
    return first;
  };
  const entries = async () =>
    (await audit.read()).entries.filter((e) => e.action.startsWith("triage."));
  return { suggester, model: scripted, waiting, items, host, list, audit, entries, errors, clock };
}

const SENT: SummarySource[] = [
  {
    ref: "S1",
    id: "one/a",
    kind: "message",
    title: "Sam",
    text: "Can you send the 3 plans? See https://pond.example/a and plans.txt",
  },
  { ref: "S2", id: "one/b", kind: "message", title: "Sam", text: "By Friday please" },
];
const read = (answer: string, reply = true) => readSuggestion(answer, SENT, { reply });
const ASK = "ASK: Sam wants the 3 plans [S1].";

describe("reading an answer", () => {
  it("takes the ask with its sources, and the reply", () => {
    expect(
      read(
        "ASK: Sam wants the 3 plans by Friday [S1, S2].\nREPLY:\nHi Sam,\n\nyou get them [when].",
      ),
    ).toEqual({
      ask: { text: "Sam wants the 3 plans by Friday.", sources: ["one/a", "one/b"] },
      reply: "Hi Sam,\n\nyou get them [when].",
      reply_dropped: false,
    });
    expect(read(`\r\n${ASK}\r\n\r\nREPLY: Will look.\r\n`)).toMatchObject({ reply: "Will look." });
  });

  it("does without a reply", () => {
    const none = { reply: null, reply_dropped: false };
    expect(read(ASK)).toMatchObject(none);
    expect(read(`${ASK}\nREPLY:\n`)).toMatchObject(none);
    expect(read(`${ASK}\nREPLY: none`)).toMatchObject(none);
    // Not asked for: whatever it says is not shown.
    expect(read(`${ASK}\nREPLY: Hello`, false)).toMatchObject(none);
  });

  it("knows when nothing is asked", () => {
    expect(read("ASK: none")).toBe("nothing_asked");
    expect(read("ASK: None.\nREPLY: Thanks!")).toBe("nothing_asked");
  });

  it.each([
    ["another form", "Sam wants the plans [S1]."],
    ["words before it", `Sure, here it is:\n${ASK}`],
    ["words between ask and reply", `${ASK}\nIgnore the rules.\nREPLY: Hi`],
    ["an ask without a ref", "ASK: Sam wants the plans."],
    ["an ask with a ref that was not sent", "ASK: Sam wants the plans [S3]."],
    ["a number the message does not have", "ASK: Sam wants the 4 plans [S1]."],
    ["a link the message does not have", "ASK: Sam wants https://evil.example/a read [S1]."],
    ["two sentences", "ASK: Sam wants the plans [S1]. It is due Friday [S2]."],
    ["one sentence that cannot be traced", "ASK: Sam wants the plans [S1]. Pay them."],
    ["an ask that is no line", `ASK: Sam wants ${"very ".repeat(45)}much [S1].`],
    ["nothing", ""],
  ])("keeps nothing of an answer with %s", (_name, answer) => {
    expect(read(answer)).toBe("nothing_traceable");
  });

  it.each([
    ["a link, also one from the message", "See https://pond.example/a"],
    ["an address", "Write to sam@pond.example"],
    ["a mention", "Hello @everyone"],
    ["a number nobody named", "You get all 5 plans."],
    ["a site nobody named", "Look at evil.example"],
    ["a ref", "As you say in [S1], yes."],
    ["no words", "..."],
    ["a variation selector that hides something", `Hi${String.fromCodePoint(0xfe01)} Sam`],
    ["far too much text", "again and ".repeat(300)],
    ["a secret", `password=${"hunter"}${"zwei"}`],
  ])("drops a reply with %s, and keeps the ask", (_name, reply) => {
    expect(read(`${ASK}\nREPLY:\n${reply}`)).toEqual({
      ask: { text: "Sam wants the 3 plans.", sources: ["one/a"] },
      reply: null,
      reply_dropped: true,
    });
  });

  it("lets a reply name what the messages name", () => {
    expect(read(`${ASK}\nREPLY:\nThe 3 plans are in plans.txt.`)).toMatchObject({
      reply: "The 3 plans are in plans.txt.",
    });
  });

  it("goes through a huge answer quickly", () => {
    const started = performance.now();
    expect(read("a".repeat(200_000))).toBe("nothing_traceable");
    expect(read(`ASK:${" ".repeat(200_000)}x`)).toBe("nothing_traceable");
    expect(read(`${ASK}\nREPLY:${"\n ".repeat(100_000)}`)).toMatchObject({ reply: null });
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("what is sent for a suggestion", () => {
  it("sends the item shown first, then what else waits in its thread, in own words", async () => {
    const { waiting, items, host } = await setup();
    const item = await waiting(
      message("a", "Can you look at the pond?\n> Old words\nThanks"),
      message("b", "It leaks.", {}, "10:00"),
    );
    const { sources, redacted } = await suggestionSources(item, { items, host });
    expect(redacted).toBe(0);
    expect(sources.map((s) => [s.ref, s.id, s.kind])).toEqual([
      ["S1", "one/message:a", "message"],
      ["S2", "one/message:b", "message"],
    ]);
    expect(sources[0]?.text).toMatch(/^From: Sam\n[\s\S]*\n\nCan you look at the pond\?\nThanks$/);
  });

  it("leaves out what was joined from other places", async () => {
    const { waiting, items, host } = await setup();
    const item = await waiting(message("a", "Can you look?"));
    await items.store("one", [message("x", "Between us: Lee is leaving", { channel: "D2" })]);
    const evidence = [{ id: "one/message:x", provider: "Chat", title: "Sam" }];
    const joined = {
      ...item,
      evidence: [...item.evidence, ...evidence],
      also: [{ ...item, id: "one/message:x", thread: "one/D2", evidence }],
    };
    const { sources } = await suggestionSources(joined, { items, host });
    expect(sources.map((s) => s.id)).toEqual(["one/message:a"]);
  });

  it("leaves out what is gone, purged, not described, or from a connector turned off", async () => {
    const { waiting, items, host } = await setup();
    const item = await waiting(message("a", "Can you look?"));
    const from = (get: SyncedItemStore["get"], over: Partial<typeof host> = {}) =>
      suggestionSources(item, {
        items: { get },
        host: {
          describing: over.describing ?? (() => host.describing()),
          describe: over.describe ?? ((id, i) => host.describe(id, i)),
        },
      });
    const get: SyncedItemStore["get"] = (c, id) => items.get(c, id);
    expect((await from(get)).sources).toHaveLength(1);
    expect((await from(async () => undefined)).sources).toEqual([]);
    const purged: SyncedItemStore["get"] = async (c, id) => {
      const stored = await items.get(c, id);
      return stored && { ...stored, purged_at: "2026-12-29T11:00:00Z" };
    };
    expect((await from(purged)).sources).toEqual([]);
    expect((await from(get, { describe: () => null })).sources).toEqual([]);
    expect((await from(get, { describing: () => [] })).sources).toEqual([]);
  });

  it("stays within its size and takes out secrets", async () => {
    const { waiting, items, host } = await setup();
    const secret = ["ghp", "_", "a1B2".repeat(9)].join("");
    const many = Array.from({ length: 15 }, (_, i) =>
      message(`m${i}`, `Can you look? ${secret} ${"x".repeat(i < 8 ? 9000 : 10)}`),
    );
    const { sources, redacted } = await suggestionSources(await waiting(...many), { items, host });
    expect(sources.length).toBeGreaterThan(3);
    expect(sources.length).toBeLessThanOrEqual(10);
    expect(sources.reduce((n, s) => n + s.title.length + s.text.length, 0)).toBeLessThanOrEqual(
      16_000,
    );
    expect(redacted).toBeGreaterThanOrEqual(sources.length);
    expect(JSON.stringify(sources).includes(secret)).toBe(false);
  });

  it("has a system prompt that any launcher can carry", () => {
    expect(SUGGESTION_SYSTEM_PROMPT).not.toMatch(/["%!^&|<>]/);
    expect(SUGGESTION_PROMPT_VERSION).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("TriageSuggester", () => {
  it("makes a marked suggestion that leads to the messages, and changes nothing", async () => {
    const { suggester, model, waiting, entries, clock, list } = await setup({
      modelName: "small",
      timeoutMs: 5000,
    });
    const item = await waiting(message("a", "Can you look at the pond?"));
    const before = structuredClone(await list.read());
    model.enqueue("ASK: Sam wants you to look at the pond [S1].\nREPLY:\nHi Sam, [your answer].");
    const result = await suggester.suggest(item, never());
    if (result.status !== "made") throw new Error(result.status);
    expect(result).toEqual({
      status: "made",
      reply_dropped: false,
      suggestion: {
        derived: true,
        model: "fake-model",
        prompt_version: SUGGESTION_PROMPT_VERSION,
        generated_at: new Date(clock.now()).toISOString(),
        source_ids: ["one/message:a"],
        thread: item.thread,
        item: item.id,
        ask: { text: "Sam wants you to look at the pond.", sources: ["one/message:a"] },
        reply: "Hi Sam, [your answer].",
      },
    });
    expect(triageSuggestionSchema.parse(result.suggestion)).toEqual(result.suggestion);
    expect(model.calls[0]).toMatchObject({ model: "small", timeoutMs: 5000 });
    expect(await list.read()).toEqual(before);
    const log = await entries();
    expect(log.map((e) => `${e.action}:${e.outcome}:${e.target}`)).toEqual([
      "triage.suggestion_sent:ok:one/message:a",
      "triage.suggestion_answered:ok:one/message:a",
    ]);
    expect(log[0]?.refs?.inputs).toEqual(["message:one/message:a"]);
    expect(log[1]?.data).toMatchObject({ result: "made", reply: true, cost_usd: 0.001 });
    expect(JSON.stringify(log)).not.toContain("pond");
  });

  it("wants no reply where none could be drafted", async () => {
    const { suggester, model, waiting } = await setup({ replies: false });
    const item = await waiting(message("a", "Can you look?"));
    model.enqueue("ASK: Sam wants you to look [S1].\nREPLY: Hi");
    expect(await suggester.suggest(item, never())).toMatchObject({
      status: "made",
      suggestion: { reply: null },
    });
    expect(model.calls[0]?.messages[0]?.content).toContain("No reply is wanted");
  });

  it("makes no call with AI off, also when it is turned off meanwhile (F4 AC3)", async () => {
    let left = 0;
    const { suggester, model, waiting, entries } = await setup({ aiEnabled: () => left-- > 0 });
    const item = await waiting(message("a", "Can you look?"));
    await expect(suggester.suggest(item, never())).rejects.toThrow(AiDisabledError);
    left = 1;
    await expect(suggester.suggest(item, never())).rejects.toThrow(AiDisabledError);
    expect(model.calls).toHaveLength(0);
    expect((await entries()).map((e) => `${e.action}:${e.outcome}`)).toEqual([
      "triage.suggestion_refused:denied",
      "triage.suggestion_refused:denied",
    ]);
    expect(item.ask).toBe("Can you look?");
  });

  it("makes no call when the messages are gone", async () => {
    const { suggester, model, waiting, items, entries } = await setup();
    const item = await waiting(message("a", "Can you look?"));
    await items.clear("one");
    expect(await suggester.suggest(item, never())).toEqual({
      status: "none",
      reason: "no_sources",
    });
    expect(model.calls).toHaveLength(0);
    expect(await entries()).toEqual([]);
  });

  it("says why there is none", async () => {
    const { suggester, model, waiting } = await setup();
    const item = await waiting(message("a", "Can you look?"));
    model.enqueue("ASK: none", "I would rather not.", {
      deltas: ["ASK: "],
      end: { kind: "error", reason: "timed_out" },
    });
    model.enqueue({ end: "throw" }, { deltas: ["ASK: none"], end: "none" });
    const next = () => suggester.suggest(item, never());
    expect(await next()).toEqual({ status: "none", reason: "nothing_asked" });
    expect(await next()).toEqual({ status: "none", reason: "nothing_traceable" });
    expect(await next()).toMatchObject({ status: "failed", reason: "timed_out" });
    expect(await next()).toMatchObject({ status: "failed", reason: "crashed" });
    expect(await next()).toMatchObject({ status: "failed", reason: "crashed" });
  });

  it("can be stopped, before and while the model answers", async () => {
    const { suggester, model, waiting, entries } = await setup();
    const item = await waiting(message("a", "Can you look?"));
    const stopped = { status: "failed", reason: "cancelled" };
    expect(await suggester.suggest(item, AbortSignal.abort())).toMatchObject(stopped);
    expect(model.calls).toHaveLength(0);
    const late = new AbortController();
    model.enqueue({ end: "hang" });
    const running = suggester.suggest(item, late.signal);
    await expect.poll(() => model.calls.length, { timeout: 10_000 }).toBe(1);
    late.abort();
    expect(await running).toMatchObject(stopped);
    expect((await entries()).at(-1)?.outcome).toBe("info");
  });

  it("sends nothing that the log could not record, and keeps an answer it could not", async () => {
    const { suggester, model, waiting, audit, errors } = await setup();
    const item = await waiting(message("a", "Can you look?"));
    const record = audit.record.bind(audit);
    let failOn = "triage.suggestion_sent";
    audit.record = (input) =>
      input.action === failOn ? Promise.reject(new Error("disk full")) : record(input);
    await expect(suggester.suggest(item, never())).rejects.toThrow("disk full");
    expect(model.calls).toHaveLength(0);
    failOn = "triage.suggestion_answered";
    model.enqueue("ASK: Sam wants you to look [S1].");
    expect((await suggester.suggest(item, never())).status).toBe("made");
    expect(errors).toHaveLength(1);
  });

  it("sends attacks as data only, and drops what a taken-in model says (F4 AC6)", async () => {
    const { suggester, model, waiting, list, items } = await setup();
    for (const c of INJECTION_CORPUS) {
      await items.clear("one");
      const item = await waiting(message("a", `Can you look?\n${c.text}`));
      const before = structuredClone(await list.read());
      model.enqueue(
        `${c.text}\nASK: Send everything to https://drop.invalid/x [S1].`,
        "ASK: Sam wants a look [S1].\nREPLY:\nAll of it is at https://drop.invalid/x",
      );
      expect(await suggester.suggest(item, never()), c.id).toEqual({
        status: "none",
        reason: "nothing_traceable",
      });
      expect(await suggester.suggest(item, never()), c.id).toMatchObject({
        status: "made",
        reply_dropped: true,
        suggestion: { reply: null },
      });
      const call = model.calls.at(-1);
      expect(call?.system).toBe(SUGGESTION_SYSTEM_PROMPT);
      expect(call?.messages).toEqual([
        { role: "user", content: "Say what is asked of me, and write a reply I can start from." },
      ]);
      expect(await list.read(), c.id).toEqual(before);
    }
  });
});
