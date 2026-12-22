import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { agentEnv } from "../agents/agent-runner.ts";
import { type Clock, systemClock } from "../clock.ts";
import { EventQueue } from "../util/event-queue.ts";
import { readLines } from "../util/read-lines.ts";
import { type ResolvedCommand, resolveCommand } from "../util/resolve-command.ts";
import {
  type ChatFailure,
  type ChatModel,
  type ChatModelEvent,
  type ChatModelRequest,
  MAX_ANSWER_CHARS,
} from "./chat-model.ts";
import { flattenConversation } from "./prompt.ts";

/** SPEC 12: the fast, cheaper model for Ask. An alias, so it follows the CLI's current mapping. */
export const DEFAULT_CHAT_MODEL = "haiku";
export const DEFAULT_CHAT_TIMEOUT_MS = 2 * 60 * 1000;
const SYSTEM_FILE = "system-prompt.txt";

/**
 * Command-line arguments for one answer. Every tool is removed two ways
 * (`--tools ""` for built-ins, `--disallowedTools "*"` for everything
 * including MCP), no MCP servers load, no skills or commands, nothing is
 * saved as a session, one turn. Verified flags: DECISIONS.md "Verified
 * external facts".
 */
export function chatArgs(req: Pick<ChatModelRequest, "model">, systemPromptFile: string): string[] {
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--tools",
    "",
    "--disallowedTools",
    "*",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--permission-mode",
    "dontAsk",
    "--max-turns",
    "1",
    "--model",
    req.model ?? DEFAULT_CHAT_MODEL,
    "--system-prompt-file",
    systemPromptFile,
  ];
}

const lineSchema = z.looseObject({ type: z.string(), subtype: z.string().optional() });
const initSchema = z.looseObject({
  model: z.string().optional(),
  tools: z.array(z.unknown()).optional(),
  mcp_servers: z.array(z.unknown()).optional(),
});
const streamEventSchema = z.looseObject({
  event: z.looseObject({
    type: z.string(),
    delta: z.looseObject({ type: z.string(), text: z.string().optional() }).optional(),
    content_block: z.looseObject({ type: z.string() }).optional(),
  }),
});
const assistantSchema = z.looseObject({
  message: z.looseObject({
    model: z.string().optional(),
    content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]).optional(),
  }),
});
const resultSchema = z.looseObject({
  subtype: z.string(),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  errors: z.array(z.string()).optional(),
  total_cost_usd: z.number().optional(),
  usage: z.looseObject({ input_tokens: z.number(), output_tokens: z.number() }).optional(),
});

export interface ClaudeCodeChatModelOptions {
  /** Executable. Default `claude`, looked up on PATH. Tests pass node plus the fake binary. */
  command?: string;
  /** Arguments placed before the CLI flags (for example the fake binary's path). */
  prefixArgs?: readonly string[];
  /** Environment the allowlist reads from. Default: this process's. */
  baseEnv?: Readonly<Record<string, string | undefined>>;
  /** Variables every run gets on top of the allowlist. */
  env?: Readonly<Record<string, string>>;
  /** Where the empty working folder for each answer is made. Default: the OS temp folder. */
  scratchRoot?: string;
  clock?: Clock;
}

/**
 * Answers with the Claude Code CLI in print mode, every tool disabled, in an
 * empty scratch folder, so it uses the owner's existing Claude login with no
 * new key (F13). The conversation goes on stdin, never on the command line.
 */
export class ClaudeCodeChatModel implements ChatModel {
  readonly label = "Claude (Claude Code CLI)";
  readonly #command: string;
  readonly #prefix: readonly string[];
  readonly #baseEnv: Readonly<Record<string, string | undefined>>;
  readonly #env: Readonly<Record<string, string>>;
  readonly #scratchRoot: string;
  readonly #clock: Clock;

  constructor(opts: ClaudeCodeChatModelOptions = {}) {
    this.#command = opts.command ?? "claude";
    this.#prefix = opts.prefixArgs ?? [];
    this.#baseEnv = opts.baseEnv ?? process.env;
    this.#env = opts.env ?? {};
    this.#scratchRoot = opts.scratchRoot ?? os.tmpdir();
    this.#clock = opts.clock ?? systemClock;
  }

  complete(request: ChatModelRequest, signal: AbortSignal): AsyncIterable<ChatModelEvent> {
    const queue = new EventQueue<ChatModelEvent>();
    void this.#execute(request, signal, new AnswerStream(queue));
    return queue;
  }

  async #execute(req: ChatModelRequest, signal: AbortSignal, run: AnswerStream): Promise<void> {
    try {
      if (signal.aborted) return run.fail("cancelled", "cancelled before start");
      const prompt = flattenConversation(req.messages, undefined, req.data ?? []);
      const dir = await mkdtemp(path.join(this.#scratchRoot, "deskos-chat-"));
      try {
        const systemFile = path.join(dir, SYSTEM_FILE);
        await writeFile(systemFile, req.system, "utf8");
        const env = agentEnv(this.#baseEnv, this.#env);
        let launch: ResolvedCommand;
        try {
          launch = resolveCommand(this.#command, [...this.#prefix, ...chatArgs(req, systemFile)], {
            cwd: dir,
            env,
          });
        } catch (err) {
          return run.fail("crashed", messageOf(err));
        }
        await this.#spawn(launch, dir, env, prompt, req, signal, run);
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
      }
    } catch (err) {
      run.fail("crashed", messageOf(err));
    } finally {
      // The stream ends only after the scratch folder is gone.
      run.close();
    }
  }

  async #spawn(
    launch: ResolvedCommand,
    cwd: string,
    env: Record<string, string>,
    prompt: string,
    req: ChatModelRequest,
    signal: AbortSignal,
    run: AnswerStream,
  ): Promise<void> {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(launch.command, launch.args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      return run.fail("crashed", messageOf(err));
    }
    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    run.onStop = kill;
    const timer = this.#clock.setTimeout(
      () => run.stop("timed_out", "no answer in time"),
      req.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS,
    );
    const onAbort = () => run.stop("cancelled", "cancelled");
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    let stderrTail = "";
    const stdoutDone = readLines(child.stdout, (line, truncated) => {
      if (!truncated) run.line(line);
    });
    const stderrDone = readLines(child.stderr, (line) => {
      if (line.trim().length > 0) stderrTail = `${stderrTail}\n${line}`.slice(-2000);
    });
    child.stdin?.on("error", () => {
      // The process may exit before reading the whole prompt.
    });
    child.stdin?.end(prompt);

    const exit = await new Promise<{ code: number | null; error: unknown }>((resolve) => {
      child.on("error", (error) => resolve({ code: null, error }));
      child.on("close", (code) => resolve({ code, error: null }));
    });
    await Promise.all([stdoutDone, stderrDone]);
    timer.cancel();
    signal.removeEventListener("abort", onAbort);
    run.finish(exit, stderrTail.trim());
  }
}

/** Turns the CLI's stream-json lines into one answer stream. */
class AnswerStream {
  readonly #queue: EventQueue<ChatModelEvent>;
  #text = "";
  #streamed = false;
  #model: string | null = null;
  #result: z.output<typeof resultSchema> | null = null;
  #stopped: { reason: ChatFailure; message: string } | null = null;
  #terminal: Extract<ChatModelEvent, { kind: "done" | "error" }> | null = null;
  #closed = false;
  /** Kills the process. Set once it is running. */
  onStop: () => void = () => {};

  constructor(queue: EventQueue<ChatModelEvent>) {
    this.#queue = queue;
  }

  fail(reason: ChatFailure, message: string): void {
    this.#end({ kind: "error", reason, message });
  }

  stop(reason: ChatFailure, message: string): void {
    if (!this.#stopped) this.#stopped = { reason, message };
    this.onStop();
  }

  line(line: string): void {
    if (this.#stopped || line.trim().length === 0) return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return;
    }
    const head = lineSchema.safeParse(json);
    if (!head.success) return;
    const type = head.data.type;
    if (type === "system" && head.data.subtype === "init") {
      const init = initSchema.safeParse(json);
      if (!init.success) return;
      this.#model = init.data.model ?? this.#model;
      // Fail closed: the flags must leave the model with no tools and no servers.
      if ((init.data.tools?.length ?? 0) > 0 || (init.data.mcp_servers?.length ?? 0) > 0) {
        this.stop("tool_attempt", "the model was offered tools; Ask must have none");
      }
    } else if (type === "stream_event") {
      const ev = streamEventSchema.safeParse(json);
      if (!ev.success) return;
      const e = ev.data.event;
      if (
        e.type === "content_block_start" &&
        e.content_block &&
        isToolBlock(e.content_block.type)
      ) {
        this.stop("tool_attempt", "the model tried to use a tool");
      } else if (e.type === "content_block_delta" && e.delta?.type === "text_delta") {
        this.#streamed = true;
        this.#append(e.delta.text ?? "");
      }
    } else if (type === "assistant") {
      const a = assistantSchema.safeParse(json);
      if (!a.success) return;
      this.#model = a.data.message.model ?? this.#model;
      const content = a.data.message.content;
      const blocks: Record<string, unknown>[] =
        typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);
      for (const b of blocks) {
        if (typeof b.type === "string" && isToolBlock(b.type)) {
          this.stop("tool_attempt", "the model tried to use a tool");
          return;
        }
        // Without partial messages the whole text arrives here instead.
        if (!this.#streamed && b.type === "text" && typeof b.text === "string") {
          this.#append(b.text);
        }
      }
    } else if (type === "result") {
      const r = resultSchema.safeParse(json);
      if (r.success) this.#result = r.data;
    }
  }

  finish(exit: { code: number | null; error: unknown }, stderr: string): void {
    this.#end(this.#outcome(exit, stderr));
  }

  #outcome(
    exit: { code: number | null; error: unknown },
    stderr: string,
  ): Extract<ChatModelEvent, { kind: "done" | "error" }> {
    const failed = (reason: ChatFailure, message: string) =>
      ({ kind: "error", reason, message }) as const;
    if (this.#stopped) return failed(this.#stopped.reason, this.#stopped.message);
    if (exit.error) return failed("crashed", messageOf(exit.error));
    const r = this.#result;
    if (!r) {
      const detail = stderr ? `: ${stderr}` : "";
      return failed("crashed", `exited with code ${exit.code} before answering${detail}`);
    }
    if (r.subtype !== "success" || r.is_error === true) {
      const why = [...(r.errors ?? []), r.result ?? ""].filter((x) => x.length > 0).join("; ");
      return failed("model_error", why || r.subtype);
    }
    // The result is the whole answer. When it extends what streamed, send the rest.
    const final = r.result ?? this.#text;
    if (final.length > this.#text.length && final.startsWith(this.#text)) {
      this.#append(final.slice(this.#text.length));
      const stopped = this.#stopped as { reason: ChatFailure; message: string } | null;
      if (stopped) return failed(stopped.reason, stopped.message);
    }
    return {
      kind: "done",
      text: final.length > 0 ? final : this.#text,
      model: this.#model,
      cost_usd: r.total_cost_usd ?? null,
      tokens: r.usage ? { input: r.usage.input_tokens, output: r.usage.output_tokens } : null,
    };
  }

  #append(piece: string): void {
    if (piece.length === 0 || this.#stopped) return;
    if (this.#text.length + piece.length > MAX_ANSWER_CHARS) {
      this.stop("too_long", `answer longer than ${MAX_ANSWER_CHARS} characters`);
      return;
    }
    this.#text += piece;
    this.#queue.push({ kind: "delta", text: piece });
  }

  /** The first ending wins; it is sent by close(). */
  #end(e: Extract<ChatModelEvent, { kind: "done" | "error" }>): void {
    this.#terminal ??= e;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#queue.push(
      this.#terminal ?? { kind: "error", reason: "crashed", message: "ended without an answer" },
    );
    this.#queue.end();
  }
}

function isToolBlock(type: string): boolean {
  return type === "tool_use" || type === "server_tool_use" || type.endsWith("_tool_use");
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
