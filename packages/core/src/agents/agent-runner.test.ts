import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  type FakeClaudeScenario,
  fakeClaudeScenarios,
  makeTempDir,
  prepareFakeClaude,
} from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgentEvent,
  type AgentRunRequest,
  agentEnv,
  ClaudeCodeRunner,
  claudeArgs,
  SANDBOX_RULES,
} from "./agent-runner.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

/** Runs the fake claude with a scenario in a fresh sandbox folder. */
async function run(
  scenario: FakeClaudeScenario,
  req: Partial<AgentRunRequest> = {},
  opts: { signal?: AbortSignal; baseEnv?: Record<string, string> } = {},
) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const sandbox = path.join(t.dir, "sandbox");
  mkdirSync(sandbox);
  const fake = prepareFakeClaude(scenario, t.dir);
  const runner = new ClaudeCodeRunner({
    command: fake.command,
    prefixArgs: fake.args,
    ...(opts.baseEnv ? { baseEnv: opts.baseEnv } : {}),
  });
  const events = await collect(
    runner.run(
      { cwd: sandbox, prompt: "Fix the thing", ...req, env: { ...fake.env, ...req.env } },
      opts.signal ?? new AbortController().signal,
    ),
  );
  const finished = events.at(-1);
  if (finished?.kind !== "finished") throw new Error("last event must be finished");
  return { events, finished, record: fake.readRecord(), sandbox };
}

describe("claudeArgs", () => {
  it("uses print mode, stream-json, acceptEdits, strict MCP, and the sandbox rules", () => {
    const args = claudeArgs({ cwd: "x", prompt: "p" });
    expect(args.slice(0, 9)).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "acceptEdits",
      "--strict-mcp-config",
      // The owner's own Claude settings (allow rules) never reach an agent.
      "--setting-sources",
      "",
    ]);
    expect(args).toContain(SANDBOX_RULES);
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe("WebFetch,WebSearch");
    // The prompt never goes on the command line.
    expect(args).not.toContain("p");
    for (const banned of ["bypassPermissions", "--dangerously-skip-permissions", "--mcp-config"]) {
      expect(args).not.toContain(banned);
    }
  });

  it("adds model, limits, tools, extra folders, and resume when asked", () => {
    const args = claudeArgs({
      cwd: "x",
      prompt: "p",
      resumeSessionId: "s-1",
      model: "sonnet",
      maxTurns: 30,
      maxBudgetUsd: 2.5,
      allowedTools: ["Bash(npm test *)", "Bash(npm run lint *)"],
      disallowedTools: ["WebFetch", "Bash(rm *)"],
      addDirs: ["/data/shared"],
      systemPromptAppend: "Keep changes small.",
    });
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    expect(after("--resume")).toBe("s-1");
    expect(after("--model")).toBe("sonnet");
    expect(after("--max-turns")).toBe("30");
    expect(after("--max-budget-usd")).toBe("2.50");
    expect(after("--allowedTools")).toBe("Bash(npm test *),Bash(npm run lint *)");
    expect(after("--disallowedTools")).toBe("WebFetch,WebSearch,Bash(rm *)");
    expect(after("--add-dir")).toBe("/data/shared");
    expect(after("--append-system-prompt")).toBe(`${SANDBOX_RULES}\n\nKeep changes small.`);
  });
});

describe("agentEnv", () => {
  it("keeps only allowlisted and auth variables, then adds the request's", () => {
    const env = agentEnv(
      {
        PATH: "/bin",
        HOME: "/home/a",
        ANTHROPIC_API_KEY: "k",
        CLAUDE_CONFIG_DIR: "/c",
        DESKOS_HOME: "/secret/place",
        AWS_SECRET_ACCESS_KEY: "nope",
        GITHUB_TOKEN: "nope",
        UNSET: undefined,
      },
      { EXTRA: "1" },
    );
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/home/a",
      ANTHROPIC_API_KEY: "k",
      CLAUDE_CONFIG_DIR: "/c",
      EXTRA: "1",
    });
  });
});

describe("ClaudeCodeRunner with the fake claude binary", () => {
  it("success: started, text, finished with cost, tokens, and session", async () => {
    const { events, finished } = await run(
      fakeClaudeScenarios.success({ text: "All fixed.", costUsd: 0.12 }),
    );
    expect(events.map((e) => e.kind)).toEqual(["started", "text", "finished"]);
    expect(events[0]).toMatchObject({ session_id: "fake-session-0001", model: "fake-model" });
    expect(finished).toMatchObject({
      outcome: "success",
      subtype: "success",
      session_id: "fake-session-0001",
      cost_usd: 0.12,
      tokens: { input: 10, output: 20 },
      turns: 1,
      exit_code: 0,
      result: "All fixed.",
      errors: [],
    });
  });

  it("runs in the sandbox, reads the prompt from stdin, and gets a clean environment", async () => {
    const scenario = { ...fakeClaudeScenarios.success(), readStdin: true };
    const { record, sandbox } = await run(
      scenario,
      { prompt: "Only this workspace's task" },
      {
        baseEnv: {
          PATH: process.env.PATH ?? "",
          SystemRoot: process.env.SystemRoot ?? "",
          DESKOS_TOKEN: "do-not-leak",
          OTHER_WORKSPACE_SECRET: "do-not-leak",
        },
      },
    );
    expect(path.resolve(record?.cwd ?? "")).toBe(path.resolve(sandbox));
    expect(record?.stdin).toBe("Only this workspace's task");
    expect(record?.argv.join(" ")).not.toContain("Only this workspace's task");
    expect(record?.envKeys).not.toContain("DESKOS_TOKEN");
    expect(record?.envKeys).not.toContain("OTHER_WORKSPACE_SECRET");
    expect(record?.argv).toContain("--strict-mcp-config");
  });

  it("partial: no result and a non-zero exit is a crash, with the text kept", async () => {
    const { events, finished } = await run(fakeClaudeScenarios.partial());
    expect(events.some((e) => e.kind === "text")).toBe(true);
    expect(finished).toMatchObject({
      outcome: "crashed",
      exit_code: 1,
      session_id: "fake-session-0001",
    });
    expect(finished.errors[0]).toMatch(/before reporting a result/);
  });

  it("malformed: bad lines are preserved as malformed events, never a crash of the runner", async () => {
    const { events, finished } = await run(fakeClaudeScenarios.malformed());
    const bad = events.filter((e) => e.kind === "malformed");
    expect(bad.map((e) => (e.kind === "malformed" ? e.line : ""))).toEqual([
      "{this is not json",
      '{"type":42,"nonsense":true}',
      "plain text line",
    ]);
    expect(finished.outcome).toBe("crashed");
  });

  it("crash: stderr is captured and the outcome is crashed", async () => {
    const { events, finished } = await run(fakeClaudeScenarios.crash("disk on fire"));
    expect(events.some((e) => e.kind === "stderr" && e.text.includes("disk on fire"))).toBe(true);
    expect(finished).toMatchObject({ outcome: "crashed", exit_code: 70 });
  });

  it("hanging: the wall-time limit kills it", async () => {
    // Long enough for the fake agent to start and report its session on a busy machine.
    const { finished } = await run(fakeClaudeScenarios.hanging(), { timeoutMs: 1500 });
    expect(finished).toMatchObject({ outcome: "timed_out", session_id: "fake-session-0001" });
  });

  it("cancel: aborting the signal kills it", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const { finished } = await run(
      fakeClaudeScenarios.hanging(),
      {},
      { signal: controller.signal },
    );
    expect(finished.outcome).toBe("cancelled");
  });

  it("slow output still completes", async () => {
    const { finished } = await run(fakeClaudeScenarios.slow(50));
    expect(finished.outcome).toBe("success");
  });

  it("huge output streams without trouble", async () => {
    const { events, finished } = await run(fakeClaudeScenarios.hugeOutput(5000));
    expect(events.filter((e) => e.kind === "text")).toHaveLength(5000);
    expect(finished).toMatchObject({ outcome: "success", cost_usd: 0.5 });
  });

  it("a single enormous line is cut and reported, not buffered without limit", async () => {
    const { events, finished } = await run({
      steps: [{ stdout: "x".repeat(2 * 1024 * 1024) }, ...fakeClaudeScenarios.success().steps],
    });
    const cut = events.find((e) => e.kind === "malformed");
    expect(cut).toMatchObject({ truncated: true });
    expect(cut?.kind === "malformed" ? cut.line.length : 0).toBe(1024 * 1024);
    expect(finished.outcome).toBe("success");
  });

  it("permission denials and tool calls are reported", async () => {
    const { events } = await run(fakeClaudeScenarios.permissionDeniedWrite("../outside.txt"));
    expect(events.map((e) => e.kind)).toEqual([
      "started",
      "tool_use",
      "tool_result",
      "denied",
      "finished",
    ]);
    expect(events[1]).toMatchObject({
      tool: "Write",
      id: "toolu_fake_0001",
      input: { file_path: "../outside.txt" },
    });
    expect(events[2]).toMatchObject({ is_error: true });
    expect(events[3]).toMatchObject({ tool: "Write", input: { file_path: "../outside.txt" } });
  });

  it("budget and turn limits map to their outcomes, with errors kept", async () => {
    const budget = await run(fakeClaudeScenarios.budgetExceeded(5));
    expect(budget.finished).toMatchObject({
      outcome: "max_budget",
      cost_usd: 5,
      result: null,
      errors: ["Budget limit reached"],
    });
    const turns = await run(fakeClaudeScenarios.maxTurns());
    expect(turns.finished.outcome).toBe("max_turns");
  });

  it("unknown message types are kept as raw events", async () => {
    const { events } = await run({
      steps: [
        { emit: { type: "system", subtype: "api_retry", attempt: 1, session_id: "s" } },
        { emit: { type: "stream_event", event: {} } },
        ...fakeClaudeScenarios.success().steps,
      ],
    });
    expect(events.filter((e) => e.kind === "raw")).toHaveLength(2);
  });

  it("the real CLI's permission_denied line (message is a string) is raw, not malformed", async () => {
    // Shape recorded from Claude Code 2.1.355 on 2026-12-22.
    const { events } = await run({
      steps: [
        {
          emit: {
            type: "system",
            subtype: "permission_denied",
            tool_name: "Bash",
            tool_use_id: "toolu_1",
            decision_reason_type: "other",
            decision_reason: "This command requires approval",
            message: "This command requires approval",
            session_id: "s",
          },
        },
        ...fakeClaudeScenarios.success().steps,
      ],
    });
    expect(events.filter((e) => e.kind === "malformed")).toEqual([]);
    expect(events.filter((e) => e.kind === "raw")).toHaveLength(1);
  });

  it("an assistant line whose message is not an object is still malformed", async () => {
    const { events } = await run({
      steps: [
        { emit: { type: "assistant", message: "oops" } },
        ...fakeClaudeScenarios.success().steps,
      ],
    });
    expect(events.filter((e) => e.kind === "malformed")).toHaveLength(1);
  });

  it("a program that cannot start ends as crashed", async () => {
    const runner = new ClaudeCodeRunner({ command: "deskos-no-such-agent-binary" });
    const events = await collect(
      runner.run({ cwd: process.cwd(), prompt: "x" }, new AbortController().signal),
    );
    expect(events).toEqual([expect.objectContaining({ kind: "finished", outcome: "crashed" })]);
  });
});
