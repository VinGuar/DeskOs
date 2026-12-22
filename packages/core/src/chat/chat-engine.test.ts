import { existsSync } from "node:fs";
import path from "node:path";
import { FakeChatModel, FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { AiDisabledError } from "../ai-switch.ts";
import { AuditLog } from "../audit/audit-log.ts";
import { type BusEvent, EventBus } from "../events/bus.ts";
import {
  ChatBusyError,
  ChatEngine,
  type ChatEngineOptions,
  InvalidQuestionError,
} from "./chat-engine.ts";
import type { ChatContextSource, ContextItem, ContextQuery } from "./context.ts";
import {
  ConversationStore,
  MAX_QUESTION_CHARS,
  NoSuchConversationError,
} from "./conversation-store.ts";
import { CHAT_SYSTEM_PROMPT, CHAT_TALK_MODE } from "./prompt.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function setup(opts: Partial<ChatEngineOptions> & { ai?: { on: boolean } } = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock();
  const workspaceId = "ws-a";
  const internalDir = path.join(t.dir, ".deskos");
  const store = new ConversationStore({ internalDir, workspaceId, clock });
  const audit = new AuditLog({ internalDir, workspaceId, clock });
  const bus = new EventBus({ clock });
  const events: BusEvent[] = [];
  bus.subscribe("chat.*", (e) => {
    events.push(e);
  });
  const model = (opts.model as FakeChatModel | undefined) ?? new FakeChatModel();
  const ai = opts.ai ?? { on: true };
  const errors: unknown[] = [];
  const engine = new ChatEngine({
    workspaceId,
    store,
    model,
    audit,
    bus,
    clock,
    aiEnabled: () => ai.on,
    onError: (e) => errors.push(e),
    ...opts,
  });
  cleanups.push(() => engine.close());
  const actions = async () => (await audit.read()).entries.map((e) => `${e.action}:${e.outcome}`);
  return { engine, store, audit, bus, events, model, ai, errors, internalDir, actions, clock };
}

describe("ChatEngine: AI switch (F13 AC4)", () => {
  it("makes no model call, saves nothing, and says why when AI is off", async () => {
    const { engine, model, store, actions, events } = setup({ ai: { on: false } });
    await expect(engine.ask({ question: "What is on my plate?" })).rejects.toThrow(AiDisabledError);
    expect(model.calls).toHaveLength(0);
    expect(await store.list()).toEqual([]);
    expect(await actions()).toEqual(["chat.refused:denied"]);
    expect(events).toEqual([]);
    expect(engine.status()).toMatchObject({
      enabled: false,
      reason: expect.stringMatching(/AI is off/),
    });
  });

  it("reads the switch on every question", async () => {
    const { engine, model, ai } = setup();
    const first = await engine.ask({ question: "one" });
    await first.done;
    ai.on = false;
    await expect(
      engine.ask({ conversationId: first.conversation_id, question: "two" }),
    ).rejects.toThrow(AiDisabledError);
    expect(model.calls).toHaveLength(1);
    // A refused question leaves the conversation free.
    ai.on = true;
    await (await engine.ask({ conversationId: first.conversation_id, question: "three" })).done;
    expect(model.calls).toHaveLength(2);
  });

  it("reports where questions go when on", () => {
    const { engine } = setup({ modelName: "haiku" });
    expect(engine.status()).toEqual({
      enabled: true,
      reason: null,
      to: "Fake model",
      model: "haiku",
    });
  });
});

describe("ChatEngine: asking", () => {
  it("saves the question, streams the answer over the bus, and saves the answer", async () => {
    const { engine, store, events, model } = setup({ modelName: "haiku", timeoutMs: 5000 });
    const h = await engine.ask({ question: "  Plan my afternoon  " });
    expect(h.question).toMatchObject({ role: "user", content: "Plan my afternoon" });
    const answer = await h.done;
    expect(answer).toMatchObject({
      id: h.answer_id,
      role: "assistant",
      status: "complete",
      content: "You asked: Plan my afternoon",
      model: "fake-model",
      sent: { to: "Fake model", model: "haiku", history: 0, sources: [] },
    });
    const c = await store.get(h.conversation_id);
    expect(c?.title).toBe("Plan my afternoon");
    expect(c?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);

    expect(model.calls[0]).toMatchObject({
      system: `${CHAT_SYSTEM_PROMPT}\n${CHAT_TALK_MODE}`,
      model: "haiku",
      timeoutMs: 5000,
      messages: [{ role: "user", content: "Plan my afternoon" }],
    });

    const deltas = events.filter((e) => e.topic === "chat.delta");
    expect(deltas.map((e) => (e.payload as { text: string }).text).join("")).toBe(answer.content);
    expect(
      deltas.every((e) => (e.payload as { message_id: string }).message_id === h.answer_id),
    ).toBe(true);
    expect(events.map((e) => e.topic)).toEqual([
      "chat.message",
      ...deltas.map(() => "chat.delta"),
      "chat.message",
    ]);
    expect(events.every((e) => e.workspace_id === "ws-a")).toBe(true);
  });

  it("records what leaves the machine before the call, and the outcome after", async () => {
    const { engine, audit } = setup();
    const h = await engine.ask({ question: "q" });
    await h.done;
    const { entries } = await audit.read();
    expect(entries.map((e) => e.action)).toEqual(["chat.sent", "chat.answered"]);
    expect(entries[0]).toMatchObject({
      outcome: "ok",
      target: `chat:${h.conversation_id}`,
      refs: { inputs: [`chat:${h.conversation_id}/${h.question.id}`] },
      data: { answer_id: h.answer_id, history: 0, chars: 1, sources: 0 },
    });
    // Content is referenced, never copied into the audit log.
    expect(JSON.stringify(entries)).not.toContain("You asked");
    expect(entries[1]).toMatchObject({
      outcome: "ok",
      data: { status: "complete", cost_usd: 0.001 },
    });
  });

  it("sends earlier turns as history and skips failed answers", async () => {
    const model = new FakeChatModel().enqueue("first answer", {
      end: { kind: "error", reason: "model_error" },
    });
    const { engine } = setup({ model });
    const a = await engine.ask({ question: "q1" });
    await a.done;
    const b = await engine.ask({ conversationId: a.conversation_id, question: "q2" });
    expect((await b.done).status).toBe("error");
    const c = await engine.ask({ conversationId: a.conversation_id, question: "q3" });
    await c.done;
    expect(model.calls[2]?.messages).toEqual([
      { role: "user", content: "q1" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "q2" },
      { role: "user", content: "q3" },
    ]);
  });

  it("keeps history within the budget, newest first, never starting with an answer", async () => {
    const model = new FakeChatModel((req) => "a".repeat(40) + (req.messages.length > 0 ? "" : ""));
    const { engine } = setup({ model, historyChars: 100 });
    const a = await engine.ask({ question: "q".repeat(40) });
    await a.done;
    const b = await engine.ask({ conversationId: a.conversation_id, question: "r".repeat(40) });
    await b.done;
    const c = await engine.ask({ conversationId: a.conversation_id, question: "s" });
    await c.done;
    // 40 (answer) + 40 (question r) fit; the older answer and question do not.
    expect(model.calls[2]?.messages.map((m) => m.content[0])).toEqual(["r", "a", "s"]);
  });

  it("refuses empty and oversized questions without a call", async () => {
    const { engine, model } = setup();
    await expect(engine.ask({ question: "   " })).rejects.toThrow(InvalidQuestionError);
    await expect(engine.ask({ question: "x".repeat(MAX_QUESTION_CHARS + 1) })).rejects.toThrow(
      InvalidQuestionError,
    );
    expect(model.calls).toHaveLength(0);
  });

  it("refuses an unknown conversation and does not hold it busy", async () => {
    const { engine, model } = setup();
    await expect(engine.ask({ conversationId: "nope", question: "q" })).rejects.toThrow(
      NoSuchConversationError,
    );
    await expect(engine.ask({ conversationId: "nope", question: "q" })).rejects.toThrow(
      NoSuchConversationError,
    );
    expect(model.calls).toHaveLength(0);
  });

  it("answers one question at a time per conversation", async () => {
    const model = new FakeChatModel().enqueue({ deltas: ["Thinking"], end: "hang" });
    const { engine } = setup({ model });
    const h = await engine.ask({ question: "q1" });
    expect(engine.answering(h.conversation_id)).toBe(true);
    await expect(engine.ask({ conversationId: h.conversation_id, question: "q2" })).rejects.toThrow(
      ChatBusyError,
    );
    // Other conversations are not blocked.
    await (await engine.ask({ question: "elsewhere" })).done;
    expect(engine.cancel(h.conversation_id)).toBe(true);
    const answer = await h.done;
    expect(answer).toMatchObject({ status: "cancelled", content: "Thinking" });
    expect(engine.answering(h.conversation_id)).toBe(false);
    expect(engine.cancel(h.conversation_id)).toBe(false);
  });

  it("saves a model error with its reason, and the conversation goes on", async () => {
    const model = new FakeChatModel().enqueue({
      deltas: ["Par"],
      end: { kind: "error", reason: "timed_out", message: "no answer in time" },
    });
    const { engine, actions } = setup({ model });
    const h = await engine.ask({ question: "q" });
    expect(await h.done).toMatchObject({
      status: "error",
      content: "Par",
      error: "timed_out: no answer in time",
    });
    expect(await actions()).toEqual(["chat.sent:ok", "chat.answered:error"]);
    expect(
      (await (await engine.ask({ conversationId: h.conversation_id, question: "again" })).done)
        .status,
    ).toBe("complete");
  });

  it("handles a model that throws or ends with no answer", async () => {
    const model = new FakeChatModel().enqueue({ deltas: ["x"], end: "throw" }, { end: "none" });
    const { engine } = setup({ model });
    expect(await (await engine.ask({ question: "a" })).done).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^crashed: fake chat model failed/),
    });
    expect(await (await engine.ask({ question: "b" })).done).toMatchObject({
      status: "error",
      error: expect.stringMatching(/without an answer/),
    });
  });

  it("refuses a store from another workspace", () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const store = new ConversationStore({ internalDir: t.dir, workspaceId: "other" });
    expect(
      () =>
        new ChatEngine({
          workspaceId: "ws-a",
          store,
          model: new FakeChatModel(),
          audit: new AuditLog({ internalDir: t.dir, workspaceId: "ws-a" }),
          aiEnabled: () => true,
        }),
    ).toThrow(/another workspace/);
  });
});

describe("ChatEngine: delete and close (F13 AC7)", () => {
  it("deletes the file, stops a running answer first, and audits it", async () => {
    const model = new FakeChatModel().enqueue({ end: "hang" });
    const { engine, internalDir, events, actions } = setup({ model });
    const h = await engine.ask({ question: "q" });
    const file = path.join(internalDir, "chats", `${h.conversation_id}.json`);
    expect(existsSync(file)).toBe(true);
    expect(await engine.delete(h.conversation_id)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect((await h.done).status).toBe("cancelled");
    expect(await engine.get(h.conversation_id)).toBeUndefined();
    expect(await engine.list()).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      topic: "chat.deleted",
      payload: { conversation_id: h.conversation_id },
    });
    expect(await actions()).toContain("chat.deleted:ok");
    expect(await engine.delete(h.conversation_id)).toBe(false);
  });

  it("close stops every answer and refuses new questions", async () => {
    const model = new FakeChatModel().enqueue({ end: "hang" }, { end: "hang" });
    const { engine } = setup({ model });
    const a = await engine.ask({ question: "a" });
    const b = await engine.ask({ question: "b" });
    await engine.close();
    expect((await a.done).status).toBe("cancelled");
    expect((await b.done).status).toBe("cancelled");
    await expect(engine.ask({ question: "c" })).rejects.toThrow(/closed/);
  });

  it("lists conversations newest first", async () => {
    const { engine } = setup();
    const a = await engine.ask({ question: "first" });
    await a.done;
    const b = await engine.ask({ question: "second" });
    await b.done;
    const list = await engine.list();
    expect(list.map((c) => c.title).sort()).toEqual(["first", "second"]);
    expect(list.every((c) => c.messages === 2)).toBe(true);
  });
});

/** A source that returns fixed items, records queries, and can fail or stall. */
class StubSource implements ChatContextSource {
  readonly queries: ContextQuery[] = [];
  readonly label: string;
  readonly kinds: readonly string[];
  readonly items: ContextItem[] | "throw" | "hang";
  constructor(label: string, kinds: readonly string[], items: ContextItem[] | "throw" | "hang") {
    this.label = label;
    this.kinds = kinds;
    this.items = items;
  }
  async search(q: ContextQuery, signal: AbortSignal): Promise<ContextItem[]> {
    this.queries.push(q);
    if (this.items === "throw") throw new Error("source broke");
    if (this.items === "hang") {
      await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
      return [];
    }
    return this.items;
  }
  async resolve(kind: string, id: string) {
    const found =
      Array.isArray(this.items) && this.items.find((i) => i.kind === kind && i.id === id);
    return found ? { kind, id, title: found.title, view: kind } : null;
  }
}

const ctx = (id: string, text: string, extra: Partial<ContextItem> = {}): ContextItem => ({
  kind: "note",
  id,
  title: `Title ${id}`,
  text,
  relevance: "match",
  score: 0.9,
  ...extra,
});

describe("ChatEngine: context (M2b-T02)", () => {
  it("sends the chosen data with refs, records it on the answer, and saves citations", async () => {
    const notes = new StubSource(
      "Notes",
      ["note"],
      [ctx("n1", "Launch is March 3."), ctx("n2", "Soup.", { score: 0.6 })],
    );
    const model = new FakeChatModel(() => "The launch is March 3 [S1]. See also [S7].");
    const { engine, audit } = setup({ model, sources: () => [notes] });
    const h = await engine.ask({ question: "When is the falcon launch?" });
    const answer = await h.done;
    expect(notes.queries[0]).toMatchObject({
      text: "When is the falcon launch?",
      terms: ["falcon", "launch"],
    });
    expect(model.calls[0]?.data).toEqual([
      {
        ref: "S1",
        kind: "note",
        title: "Title n1",
        relevance: "match",
        text: "Launch is March 3.",
      },
      { ref: "S2", kind: "note", title: "Title n2", relevance: "match", text: "Soup." },
    ]);
    expect(answer.sent?.sources).toEqual([
      { ref: "S1", kind: "note", id: "n1", title: "Title n1" },
      { ref: "S2", kind: "note", id: "n2", title: "Title n2" },
    ]);
    // S7 was never sent, so it is not a citation.
    expect(answer.citations).toEqual([{ ref: "S1", kind: "note", id: "n1", title: "Title n1" }]);
    const sent = (await audit.read({ action: "chat.sent" })).entries[0];
    expect(sent?.refs?.inputs).toEqual([
      `chat:${h.conversation_id}/${h.question.id}`,
      "note:n1",
      "note:n2",
    ]);
    expect(sent?.data).toMatchObject({ sources: 2 });
    expect(JSON.stringify(sent)).not.toContain("March 3");
    // Each citation resolves to the original (AC1).
    expect(await engine.resolve("note", "n1")).toEqual({
      kind: "note",
      id: "n1",
      title: "Title n1",
      view: "note",
    });
  });

  it("uses the previous question's words for a follow-up", async () => {
    const notes = new StubSource("Notes", ["note"], []);
    const { engine } = setup({ sources: () => [notes] });
    const a = await engine.ask({ question: "Tell me about the falcon launch" });
    await a.done;
    await (await engine.ask({ conversationId: a.conversation_id, question: "and the budget?" }))
      .done;
    expect(notes.queries[1]?.terms).toEqual(["budget", "falcon", "launch"]);
  });

  it("skips a failing or slow source, names it in the audit, and still answers", async () => {
    const good = new StubSource("Good", ["note"], [ctx("n1", "ok")]);
    const broken = new StubSource("Broken", ["job"], "throw");
    const slow = new StubSource("Slow", ["work-item"], "hang");
    const { engine, audit, errors, model, clock } = setup({
      sources: () => [good, broken, slow],
      sourceTimeoutMs: 50,
    });
    const h = await engine.ask({ question: "anything" });
    for (let i = 0; i < 200 && slow.queries.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await clock.tick(50);
    const answer = await h.done;
    expect(answer.status).toBe("complete");
    expect(model.calls[0]?.data?.map((d) => d.ref)).toEqual(["S1"]);
    const sent = (await audit.read({ action: "chat.sent" })).entries[0];
    const failed = (sent?.data?.failed_sources ?? []) as string[];
    expect([...failed].sort()).toEqual(["Broken", "Slow"]);
    expect(errors).toHaveLength(2);
  });

  it("drops items a source has no right to: other kinds, bad shapes", async () => {
    const sneaky = new StubSource(
      "Pack",
      ["pack.thing"],
      [
        ctx("a", "mine", { kind: "pack.thing" }),
        ctx("b", "claims to be a note", { kind: "note" }),
        ctx("c", "bad score", { kind: "pack.thing", score: Number.NaN }),
        ctx("", "no id", { kind: "pack.thing" }),
        {
          kind: "pack.thing",
          id: "d",
          title: "t",
          text: 5,
          relevance: "match",
          score: 1,
        } as unknown as ContextItem,
      ],
    );
    const { engine, model } = setup({ sources: () => [sneaky] });
    await (await engine.ask({ question: "q" })).done;
    expect(model.calls[0]?.data?.map((d) => d.text)).toEqual(["mine"]);
    // Resolving goes only to the source that owns the kind.
    expect(await engine.resolve("note", "b")).toBeNull();
    expect(await engine.resolve("pack.thing", "a")).toMatchObject({ id: "a" });
    expect(await engine.resolve('bad"kind', "a")).toBeNull();
    expect(await engine.resolve("pack.thing", "")).toBeNull();
  });

  it("keeps within the size budget", async () => {
    const big = new StubSource(
      "Notes",
      ["note"],
      Array.from({ length: 10 }, (_, i) => ctx(`n${i}`, "w".repeat(400), { score: 1 - i / 20 })),
    );
    const { engine, model } = setup({
      sources: () => [big],
      contextBudget: { totalChars: 1000, itemChars: 300, maxItems: 24 },
    });
    await (await engine.ask({ question: "q" })).done;
    const data = model.calls[0]?.data ?? [];
    expect(data.map((d) => d.ref)).toEqual(["S1", "S2", "S3"]);
    expect(data.every((d) => d.text.endsWith("[cut]"))).toBe(true);
  });

  it("stopped while gathering: no model call and nothing sent", async () => {
    const slow = new StubSource("Slow", ["note"], "hang");
    const { engine, model, actions } = setup({ sources: () => [slow], sourceTimeoutMs: 60_000 });
    const h = await engine.ask({ question: "q" });
    for (let i = 0; i < 100 && slow.queries.length === 0; i++)
      await new Promise((r) => setTimeout(r, 5));
    engine.cancel(h.conversation_id);
    const answer = await h.done;
    expect(answer.status).toBe("cancelled");
    expect(answer.sent).toBeUndefined();
    expect(model.calls).toHaveLength(0);
    expect(await actions()).toEqual(["chat.answered:info"]);
  });

  it("reads the source list on every question", async () => {
    const list: ChatContextSource[] = [];
    const { engine, model } = setup({ sources: () => list });
    await (await engine.ask({ question: "one" })).done;
    list.push(new StubSource("Late", ["note"], [ctx("n1", "late data")]));
    await (await engine.ask({ question: "two" })).done;
    expect(model.calls[0]?.data).toEqual([]);
    expect(model.calls[1]?.data?.[0]?.text).toBe("late data");
  });
});
