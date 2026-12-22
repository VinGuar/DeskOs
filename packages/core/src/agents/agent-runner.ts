import { spawn } from "node:child_process";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.ts";

/**
 * Runs an AI agent in a sandbox and streams normalized events (SPEC 4.5, F1).
 * Design and verified CLI facts: DECISIONS.md "AgentRunner for Claude Code
 * headless (M2-T02)".
 */
export type AgentOutcome =
  | "success"
  | "error"
  | "max_turns"
  | "max_budget"
  | "crashed"
  | "timed_out"
  | "cancelled";

export type AgentEvent =
  | { kind: "started"; at: string; session_id: string; model: string | null }
  | { kind: "text"; at: string; text: string }
  | { kind: "tool_use"; at: string; tool: string; id: string | null; input: unknown }
  | { kind: "tool_result"; at: string; id: string | null; is_error: boolean }
  | { kind: "denied"; at: string; tool: string; input: unknown }
  | { kind: "stderr"; at: string; text: string }
  | { kind: "raw"; at: string; message: Record<string, unknown> }
  | { kind: "malformed"; at: string; line: string; truncated: boolean }
  | {
      kind: "finished";
      at: string;
      outcome: AgentOutcome;
      /** The CLI's result subtype, when it sent one. */
      subtype: string | null;
      session_id: string | null;
      cost_usd: number | null;
      tokens: { input: number; output: number } | null;
      turns: number | null;
      exit_code: number | null;
      result: string | null;
      errors: string[];
    };

export interface AgentRunRequest {
  /** The sandbox folder; the agent's working directory. */
  cwd: string;
  prompt: string;
  /** Continue an earlier session (request changes). */
  resumeSessionId?: string;
  model?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  /** Rules such as `Bash(npm test *)`. Nothing beyond file edits is allowed otherwise. */
  allowedTools?: readonly string[];
  /** Added to the default list (web tools). */
  disallowedTools?: readonly string[];
  /** Extra folders the job declared and the gate approved. */
  addDirs?: readonly string[];
  /** Appended to the default system prompt. */
  systemPromptAppend?: string;
  /** Extra environment variables on top of the allowlist. */
  env?: Readonly<Record<string, string>>;
  /** Wall-time limit; the process is killed after it. */
  timeoutMs?: number;
}

export interface AgentRunner {
  run(request: AgentRunRequest, signal: AbortSignal): AsyncIterable<AgentEvent>;
}

/** Web tools are off unless a job opts in (SPEC 9.5: network off by default). */
export const DEFAULT_DISALLOWED_TOOLS = ["WebFetch", "WebSearch"] as const;

const ENV_ALLOW = [
  "PATH",
  "Path",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "PATHEXT",
  "WINDIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "SHELL",
  "USER",
  "LOGNAME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
];
const ENV_ALLOW_PREFIXES = ["ANTHROPIC_", "CLAUDE_"];

/** The environment an agent gets: an allowlist from ours, plus the request's own. */
export function agentEnv(
  base: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return { ...pickEnv(base, true), ...extra };
}

/**
 * The environment for other programs DeskOS runs in a sandbox (post-run
 * tests): the same allowlist without the agent's credentials.
 */
export function sandboxEnv(
  base: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return { ...pickEnv(base, false), ...extra };
}

function pickEnv(
  base: Readonly<Record<string, string | undefined>>,
  withAgentAuth: boolean,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (
      ENV_ALLOW.includes(key) ||
      (withAgentAuth && ENV_ALLOW_PREFIXES.some((p) => key.startsWith(p)))
    ) {
      env[key] = value;
    }
  }
  return env;
}

/** Default sandbox rules appended to the system prompt. */
export const SANDBOX_RULES =
  "You are working in an isolated sandbox folder, which is your current working directory. " +
  "Read and change files only inside it. Do not try to reach other folders, other projects, " +
  "or the network unless you were given a tool for it. If something you need is outside the " +
  "sandbox, stop and say what you need.";

/** Command-line arguments for one run. Pure, so it is tested directly. */
export function claudeArgs(req: AgentRunRequest): string[] {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "acceptEdits",
    "--strict-mcp-config",
  ];
  if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
  if (req.model) args.push("--model", req.model);
  if (req.maxTurns !== undefined) args.push("--max-turns", String(req.maxTurns));
  if (req.maxBudgetUsd !== undefined) args.push("--max-budget-usd", req.maxBudgetUsd.toFixed(2));
  if (req.allowedTools && req.allowedTools.length > 0) {
    args.push("--allowedTools", req.allowedTools.join(","));
  }
  const disallowed = [...DEFAULT_DISALLOWED_TOOLS, ...(req.disallowedTools ?? [])];
  args.push("--disallowedTools", [...new Set(disallowed)].join(","));
  for (const dir of req.addDirs ?? []) args.push("--add-dir", dir);
  const append = [SANDBOX_RULES, req.systemPromptAppend].filter(Boolean).join("\n\n");
  args.push("--append-system-prompt", append);
  return args;
}

const contentBlock = z.looseObject({ type: z.string() });
const messageLine = z.looseObject({
  type: z.string(),
  subtype: z.string().optional(),
  session_id: z.string().optional(),
  model: z.string().optional(),
  message: z
    .looseObject({ content: z.union([z.string(), z.array(contentBlock)]).optional() })
    .optional(),
});
const resultLine = z.looseObject({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean().optional(),
  session_id: z.string().optional(),
  result: z.string().optional(),
  errors: z.array(z.string()).optional(),
  total_cost_usd: z.number().optional(),
  num_turns: z.number().optional(),
  usage: z.looseObject({ input_tokens: z.number(), output_tokens: z.number() }).optional(),
  permission_denials: z
    .array(z.looseObject({ tool_name: z.string(), tool_input: z.unknown().optional() }))
    .optional(),
});

export const MAX_LINE_BYTES = 1024 * 1024;

export interface ClaudeCodeRunnerOptions {
  /** Executable. Default `claude`. Tests pass node plus the fake binary. */
  command?: string;
  /** Arguments placed before the CLI flags (for example the fake binary's path). */
  prefixArgs?: readonly string[];
  /** Environment the allowlist reads from. Default: this process's. */
  baseEnv?: Readonly<Record<string, string | undefined>>;
  /** Variables every run gets on top of the allowlist (before the request's own). */
  env?: Readonly<Record<string, string>>;
  clock?: Clock;
}

/** Spawns `claude -p` per run and turns its stream-json output into AgentEvents. */
export class ClaudeCodeRunner implements AgentRunner {
  readonly #command: string;
  readonly #prefix: readonly string[];
  readonly #baseEnv: Readonly<Record<string, string | undefined>>;
  readonly #env: Readonly<Record<string, string>>;
  readonly #clock: Clock;

  constructor(opts: ClaudeCodeRunnerOptions = {}) {
    this.#command = opts.command ?? "claude";
    this.#prefix = opts.prefixArgs ?? [];
    this.#baseEnv = opts.baseEnv ?? process.env;
    this.#env = opts.env ?? {};
    this.#clock = opts.clock ?? systemClock;
  }

  run(request: AgentRunRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const queue = new EventQueue<AgentEvent>();
    void this.#execute(request, signal, queue);
    return queue;
  }

  async #execute(
    req: AgentRunRequest,
    signal: AbortSignal,
    queue: EventQueue<AgentEvent>,
  ): Promise<void> {
    const at = () => new Date(this.#clock.now()).toISOString();
    let sessionId: string | null = null;
    let final: Extract<AgentEvent, { kind: "finished" }> | null = null;
    let timedOut = false;
    let cancelled = false;
    const push = (e: AgentEvent) => queue.push(e);

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(this.#command, [...this.#prefix, ...claudeArgs(req)], {
        cwd: req.cwd,
        env: agentEnv(this.#baseEnv, { ...this.#env, ...req.env }),
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      push(finished(at(), "crashed", { errors: [message(err)] }));
      queue.end();
      return;
    }

    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const timer =
      req.timeoutMs === undefined
        ? null
        : this.#clock.setTimeout(() => {
            timedOut = true;
            kill();
          }, req.timeoutMs);
    const onAbort = () => {
      cancelled = true;
      kill();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    const handleLine = (line: string, truncated: boolean) => {
      if (line.trim().length === 0) return;
      if (truncated) {
        push({ kind: "malformed", at: at(), line, truncated: true });
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        push({ kind: "malformed", at: at(), line, truncated: false });
        return;
      }
      const parsed = messageLine.safeParse(json);
      if (!parsed.success) {
        push({ kind: "malformed", at: at(), line, truncated: false });
        return;
      }
      const m = parsed.data;
      if (m.session_id) sessionId = m.session_id;
      if (m.type === "system" && m.subtype === "init") {
        push({ kind: "started", at: at(), session_id: m.session_id ?? "", model: m.model ?? null });
      } else if (m.type === "assistant" || m.type === "user") {
        const content = m.message?.content;
        if (typeof content === "string") {
          if (m.type === "assistant") push({ kind: "text", at: at(), text: content });
          return;
        }
        for (const block of content ?? []) {
          const b = block as Record<string, unknown>;
          if (b.type === "text" && typeof b.text === "string" && m.type === "assistant") {
            push({ kind: "text", at: at(), text: b.text });
          } else if (b.type === "tool_use") {
            push({
              kind: "tool_use",
              at: at(),
              tool: typeof b.name === "string" ? b.name : "unknown",
              id: typeof b.id === "string" ? b.id : null,
              input: b.input ?? null,
            });
          } else if (b.type === "tool_result") {
            push({
              kind: "tool_result",
              at: at(),
              id: typeof b.tool_use_id === "string" ? b.tool_use_id : null,
              is_error: b.is_error === true,
            });
          }
        }
      } else if (m.type === "result") {
        const r = resultLine.safeParse(json);
        if (!r.success) {
          push({ kind: "malformed", at: at(), line, truncated: false });
          return;
        }
        for (const d of r.data.permission_denials ?? []) {
          push({ kind: "denied", at: at(), tool: d.tool_name, input: d.tool_input ?? null });
        }
        final = finished(at(), outcomeOf(r.data.subtype, r.data.is_error), {
          subtype: r.data.subtype,
          session_id: r.data.session_id ?? sessionId,
          cost_usd: r.data.total_cost_usd ?? null,
          tokens: r.data.usage
            ? { input: r.data.usage.input_tokens, output: r.data.usage.output_tokens }
            : null,
          turns: r.data.num_turns ?? null,
          result: r.data.result ?? null,
          errors: r.data.errors ?? [],
        });
      } else {
        push({ kind: "raw", at: at(), message: m as Record<string, unknown> });
      }
    };

    const stdoutDone = readLines(child.stdout, handleLine);
    const stderrDone = readLines(child.stderr, (line) => {
      if (line.trim().length > 0) push({ kind: "stderr", at: at(), text: line.slice(0, 4000) });
    });
    child.stdin?.on("error", () => {
      // The agent may exit before reading the whole prompt.
    });
    child.stdin?.end(req.prompt);

    const exit = await new Promise<{ code: number | null; error: unknown }>((resolve) => {
      child.on("error", (error) => resolve({ code: null, error }));
      child.on("close", (code) => resolve({ code, error: null }));
    });
    await Promise.all([stdoutDone, stderrDone]);
    timer?.cancel();
    signal.removeEventListener("abort", onAbort);

    const done = final as Extract<AgentEvent, { kind: "finished" }> | null;
    if (cancelled) {
      push(
        finished(at(), "cancelled", {
          session_id: sessionId,
          exit_code: exit.code,
          ...costOf(done),
        }),
      );
    } else if (timedOut) {
      push(
        finished(at(), "timed_out", {
          session_id: sessionId,
          exit_code: exit.code,
          ...costOf(done),
        }),
      );
    } else if (exit.error) {
      push(finished(at(), "crashed", { errors: [message(exit.error)] }));
    } else if (done) {
      push({ ...done, exit_code: exit.code });
    } else {
      // No result message: the stream ended early or the process died.
      push(
        finished(at(), "crashed", {
          session_id: sessionId,
          exit_code: exit.code,
          errors: [`agent exited with code ${exit.code} before reporting a result`],
        }),
      );
    }
    queue.end();
  }
}

function outcomeOf(subtype: string, isError: boolean | undefined): AgentOutcome {
  if (subtype === "success" && isError !== true) return "success";
  if (subtype === "error_max_turns") return "max_turns";
  if (subtype === "error_max_budget_usd") return "max_budget";
  return "error";
}

function costOf(e: Extract<AgentEvent, { kind: "finished" }> | null) {
  return e ? { cost_usd: e.cost_usd, tokens: e.tokens, turns: e.turns } : {};
}

function finished(
  at: string,
  outcome: AgentOutcome,
  fields: Partial<Omit<Extract<AgentEvent, { kind: "finished" }>, "kind" | "at" | "outcome">>,
): Extract<AgentEvent, { kind: "finished" }> {
  return {
    kind: "finished",
    at,
    outcome,
    subtype: fields.subtype ?? null,
    session_id: fields.session_id ?? null,
    cost_usd: fields.cost_usd ?? null,
    tokens: fields.tokens ?? null,
    turns: fields.turns ?? null,
    exit_code: fields.exit_code ?? null,
    result: fields.result ?? null,
    errors: fields.errors ?? [],
  };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Splits a stream into lines without holding more than one line (capped) in memory. */
function readLines(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string, truncated: boolean) => void,
): Promise<void> {
  return new Promise((resolve) => {
    if (!stream) {
      resolve();
      return;
    }
    let pending: Buffer[] = [];
    let size = 0;
    let truncated = false;
    const flush = () => {
      onLine(Buffer.concat(pending).toString("utf8").replace(/\r$/, ""), truncated);
      pending = [];
      size = 0;
      truncated = false;
    };
    stream.on("data", (chunk: Buffer) => {
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] !== 10) continue;
        add(chunk.subarray(start, i));
        flush();
        start = i + 1;
      }
      add(chunk.subarray(start));
    });
    const add = (piece: Buffer) => {
      if (piece.length === 0) return;
      const room = MAX_LINE_BYTES - size;
      if (room <= 0) {
        truncated = true;
        return;
      }
      if (piece.length > room) {
        truncated = true;
        pending.push(piece.subarray(0, room));
        size = MAX_LINE_BYTES;
        return;
      }
      pending.push(piece);
      size += piece.length;
    };
    const end = () => {
      if (size > 0 || truncated) flush();
      resolve();
    };
    stream.on("end", end);
    stream.on("error", end);
  });
}

/** A push-based async iterable. */
class EventQueue<T> implements AsyncIterable<T> {
  readonly #items: T[] = [];
  readonly #waiters: ((r: IteratorResult<T>) => void)[] = [];
  #ended = false;

  push(item: T): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.#items.push(item);
  }

  end(): void {
    this.#ended = true;
    for (const w of this.#waiters.splice(0)) w({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.#ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.#waiters.push(resolve));
      },
    };
  }
}
