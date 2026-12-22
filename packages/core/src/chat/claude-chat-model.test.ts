import { mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { type FakeClaudeScenario, makeTempDir, prepareFakeClaude } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { type ChatModelEvent, type ChatModelRequest, MAX_ANSWER_CHARS } from "./chat-model.ts";
import { ClaudeCodeChatModel, chatArgs, DEFAULT_CHAT_MODEL } from "./claude-chat-model.ts";
import { CHAT_SYSTEM_PROMPT } from "./prompt.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const delta = (text: string) => ({
  emit: {
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  },
});
const init = (extra: Record<string, unknown> = {}) => ({
  emit: {
    type: "system",
    subtype: "init",
    session_id: "s1",
    model: "claude-haiku-test",
    tools: [],
    mcp_servers: [],
    ...extra,
  },
});
const result = (text: string, extra: Record<string, unknown> = {}) => ({
  emit: {
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    total_cost_usd: 0.0021,
    usage: { input_tokens: 120, output_tokens: 30 },
    ...extra,
  },
});
const assistant = (content: unknown) => ({
  emit: { type: "assistant", message: { model: "claude-haiku-test", content } },
});

function tempDir(): string {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

async function collect(events: AsyncIterable<ChatModelEvent>): Promise<ChatModelEvent[]> {
  const out: ChatModelEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

async function ask(
  scenario: FakeClaudeScenario,
  req: Partial<ChatModelRequest> = {},
  opts: { signal?: AbortSignal; baseEnv?: Record<string, string>; command?: string } = {},
) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const scratch = path.join(t.dir, "scratch");
  mkdirSync(scratch);
  const fake = prepareFakeClaude({ readStdin: true, ...scenario }, t.dir);
  const model = new ClaudeCodeChatModel({
    command: opts.command ?? fake.command,
    prefixArgs: fake.args,
    env: fake.env,
    scratchRoot: scratch,
    ...(opts.baseEnv ? { baseEnv: opts.baseEnv } : {}),
  });
  const events = await collect(
    model.complete(
      {
        system: CHAT_SYSTEM_PROMPT,
        messages: [{ role: "user", content: "What is on my plate?" }],
        ...req,
      },
      opts.signal ?? new AbortController().signal,
    ),
  );
  const last = events.at(-1);
  if (last?.kind !== "done" && last?.kind !== "error") throw new Error("no terminal event");
  expect(events.filter((e) => e.kind !== "delta")).toHaveLength(1);
  return { events, last, record: fake.readRecord(), scratch };
}

const deltas = (events: ChatModelEvent[]) =>
  events.flatMap((e) => (e.kind === "delta" ? [e.text] : []));

describe("chatArgs", () => {
  it("removes every tool, loads no servers or commands, saves no session, one turn", () => {
    const args = chatArgs({}, "/tmp/x/system-prompt.txt");
    const flag = (name: string) => args[args.indexOf(name) + 1];
    expect(args[0]).toBe("-p");
    expect(flag("--output-format")).toBe("stream-json");
    expect(args).toContain("--include-partial-messages");
    expect(flag("--tools")).toBe("");
    expect(flag("--disallowedTools")).toBe("*");
    expect(args).toContain("--strict-mcp-config");
    expect(flag("--setting-sources")).toBe("");
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--no-session-persistence");
    expect(flag("--permission-mode")).toBe("dontAsk");
    expect(flag("--max-turns")).toBe("1");
    expect(flag("--model")).toBe(DEFAULT_CHAT_MODEL);
    expect(flag("--system-prompt-file")).toBe("/tmp/x/system-prompt.txt");
    for (const banned of [
      "bypassPermissions",
      "acceptEdits",
      "--dangerously-skip-permissions",
      "--allowedTools",
      "--mcp-config",
      "--add-dir",
      "--resume",
      "--continue",
      "--settings",
    ]) {
      expect(args).not.toContain(banned);
    }
  });

  it("passes the configured model", () => {
    const args = chatArgs({ model: "sonnet" }, "f");
    expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
  });
});

describe("ClaudeCodeChatModel", () => {
  it("streams text deltas and ends with the full answer, cost, and tokens", async () => {
    const { events, last } = await ask({
      steps: [init(), delta("You have "), delta("two tasks."), result("You have two tasks.")],
    });
    expect(deltas(events)).toEqual(["You have ", "two tasks."]);
    expect(last).toEqual({
      kind: "done",
      text: "You have two tasks.",
      model: "claude-haiku-test",
      cost_usd: 0.0021,
      tokens: { input: 120, output: 30 },
    });
  });

  it("sends the conversation on stdin and the instructions in a file, in an empty scratch folder", async () => {
    const { record, scratch } = await ask(
      { steps: [init(), result("ok")] },
      {
        messages: [
          { role: "user", content: "First question" },
          { role: "assistant", content: "First answer" },
          { role: "user", content: "Second question" },
        ],
      },
    );
    if (!record) throw new Error("fake did not run");
    expect(record.stdin).toContain("First question");
    expect(record.stdin).toContain("First answer");
    expect(record.stdin).toContain("Second question");
    expect(record.systemPromptFile).toBe(CHAT_SYSTEM_PROMPT);
    // Nothing from the conversation is on the command line.
    expect(record.argv.join(" ")).not.toContain("question");
    expect(path.dirname(record.cwd)).toBe(path.resolve(scratch));
    // The scratch folder is removed afterwards.
    expect(readdirSync(scratch)).toEqual([]);
  });

  it("passes only allowlisted environment variables, keeping the CLI login", async () => {
    const { record } = await ask(
      { steps: [init(), result("ok")] },
      {},
      {
        baseEnv: {
          PATH: process.env.PATH ?? "",
          ANTHROPIC_BASE_URL: "http://localhost",
          DESKOS_TOKEN: `t${"o".repeat(3)}ken`,
          SOME_SECRET: "x",
        },
      },
    );
    expect(record?.envKeys).toContain("ANTHROPIC_BASE_URL");
    expect(record?.envKeys).not.toContain("DESKOS_TOKEN");
    expect(record?.envKeys).not.toContain("SOME_SECRET");
  });

  it("uses the assistant message when no partial messages arrive", async () => {
    const { events, last } = await ask({
      steps: [
        init(),
        assistant([{ type: "text", text: "Whole answer." }]),
        result("Whole answer."),
      ],
    });
    expect(deltas(events)).toEqual(["Whole answer."]);
    expect(last).toMatchObject({ kind: "done", text: "Whole answer." });
  });

  it("does not repeat text that already streamed when the assistant message follows", async () => {
    const { events } = await ask({
      steps: [init(), delta("Hi."), assistant([{ type: "text", text: "Hi." }]), result("Hi.")],
    });
    expect(deltas(events)).toEqual(["Hi."]);
  });

  it("sends the rest when the result extends what streamed", async () => {
    const { events, last } = await ask({ steps: [init(), delta("Part"), result("Part and more")] });
    expect(deltas(events)).toEqual(["Part", " and more"]);
    expect(last).toMatchObject({ kind: "done", text: "Part and more" });
  });

  it("ignores malformed and unknown lines", async () => {
    const { last } = await ask({
      steps: [
        { stdout: "not json" },
        { emit: { type: "future_thing", data: 1 } },
        { emit: { no_type: true } },
        init(),
        delta("ok"),
        result("ok"),
      ],
    });
    expect(last).toMatchObject({ kind: "done", text: "ok" });
  });

  it("fails closed when the CLI offers any tool", async () => {
    const { last } = await ask({
      steps: [init({ tools: ["Bash"] }), delta("x"), result("x")],
    });
    expect(last).toMatchObject({ kind: "error", reason: "tool_attempt" });
  });

  it("fails closed when an MCP server is loaded", async () => {
    const { last } = await ask({
      steps: [init({ mcp_servers: [{ name: "x", status: "connected" }] }), result("x")],
    });
    expect(last).toMatchObject({ kind: "error", reason: "tool_attempt" });
  });

  it("stops when the model starts a tool call in the stream", async () => {
    const { last } = await ask({
      steps: [
        init(),
        {
          emit: {
            type: "stream_event",
            event: {
              type: "content_block_start",
              content_block: { type: "tool_use", name: "Bash" },
            },
          },
        },
        { hang: true },
      ],
    });
    expect(last).toMatchObject({ kind: "error", reason: "tool_attempt" });
  });

  it("stops when an assistant message holds a tool call", async () => {
    const { last } = await ask({
      steps: [
        init(),
        assistant([
          { type: "text", text: "Let me check." },
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/etc/passwd" } },
        ]),
        { hang: true },
      ],
    });
    expect(last).toMatchObject({ kind: "error", reason: "tool_attempt" });
  });

  it("reports a model error result", async () => {
    const { last } = await ask({
      steps: [
        init(),
        {
          emit: {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            errors: ["overloaded"],
          },
        },
      ],
    });
    expect(last).toEqual({ kind: "error", reason: "model_error", message: "overloaded" });
  });

  it("treats is_error on a success subtype as an error", async () => {
    const { last } = await ask({
      steps: [init(), result("Not logged in", { is_error: true })],
    });
    expect(last).toMatchObject({ kind: "error", reason: "model_error", message: "Not logged in" });
  });

  it("reports a process that exits without a result, with its stderr", async () => {
    const { last } = await ask({
      steps: [{ stderr: "error: not logged in" }],
      exitCode: 1,
    });
    expect(last.kind).toBe("error");
    if (last.kind !== "error") return;
    expect(last.reason).toBe("crashed");
    expect(last.message).toContain("code 1");
    expect(last.message).toContain("not logged in");
  });

  it("reports a program that is not there", async () => {
    const { last } = await ask(
      { steps: [] },
      {},
      { command: path.join(tempDir(), "no-such-claude") },
    );
    expect(last).toMatchObject({ kind: "error", reason: "crashed" });
  });

  it("times out and kills the process", async () => {
    const { last } = await ask(
      { steps: [init(), delta("thinking"), { hang: true }] },
      { timeoutMs: 300 },
    );
    expect(last).toMatchObject({ kind: "error", reason: "timed_out" });
  });

  it("stops on abort", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const { last } = await ask(
      { steps: [init(), delta("thinking"), { hang: true }] },
      {},
      { signal: controller.signal },
    );
    expect(last).toMatchObject({ kind: "error", reason: "cancelled" });
  });

  it("does not start when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { last, record } = await ask({ steps: [result("x")] }, {}, { signal: controller.signal });
    expect(last).toMatchObject({ kind: "error", reason: "cancelled" });
    expect(record).toBeNull();
  });

  it("stops an answer over the size cap", async () => {
    const piece = "x".repeat(1000);
    const { last, events } = await ask({
      steps: [
        init(),
        { repeat: { times: MAX_ANSWER_CHARS / 1000 + 5, emit: delta(piece).emit } },
        result("never"),
      ],
    });
    expect(last).toMatchObject({ kind: "error", reason: "too_long" });
    expect(deltas(events).join("").length).toBeLessThanOrEqual(MAX_ANSWER_CHARS);
  });
});
