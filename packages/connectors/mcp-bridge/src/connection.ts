import type { Clock, TimerHandle } from "@deskos/core";
import { McpServerEnded } from "./failure.ts";
import type { ServerProcess } from "./process.ts";
import { type Message, messageSchema } from "./schemas.ts";

/** Longest message taken, in bytes. A server that sends more is stopped. */
export const MAX_MESSAGE_BYTES = 20 * 1024 * 1024;
/** How long a server gets to end by itself once its input is closed. */
export const CLOSE_MS = 2000;
const METHOD_NOT_FOUND = -32601;

/** The server answered with a JSON-RPC error. Its message is not kept. */
export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, data: unknown) {
    super(`JSON-RPC error ${code}`);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

/** No answer in time. */
export class RpcTimeout extends McpServerEnded {
  constructor(method: string) {
    super(`the MCP server did not answer in time (${method})`);
    this.name = "RpcTimeout";
  }
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: unknown) => void;
}

/** One server process and the requests in flight to it: JSON-RPC, a message per line. */
export class Connection {
  readonly #process: ServerProcess;
  readonly #clock: Clock;
  readonly #pending = new Map<number, Pending>();
  #chunks: Buffer[] = [];
  #size = 0;
  #nextId = 1;
  /** Why it ended or is ending. Null while it can be used. */
  #ended: McpServerEnded | null = null;
  #quit = false;
  #closeTimer: TimerHandle | null = null;
  /** Resolves when the process is no more, or never ran. */
  readonly gone: Promise<void>;
  #tellGone: () => void = () => {};
  /** Set once the older protocol is in use, where servers send requests too. */
  answersRequests = false;

  constructor(process: ServerProcess, clock: Clock) {
    this.#process = process;
    this.#clock = clock;
    this.gone = new Promise((resolve) => {
      this.#tellGone = resolve;
    });
    process.onOutput((chunk) => this.#read(chunk));
    process.onExit((code, error) => this.#exit(code, error));
  }

  get ended(): boolean {
    return this.#ended !== null;
  }

  /** The server started, and then stopped without being asked to. */
  get quit(): boolean {
    return this.#quit;
  }

  /** Resolves with the result as sent. Rejects with RpcError, RpcTimeout, or McpFailure. */
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<unknown> {
    if (this.#ended) return Promise.reject(this.#ended);
    const { signal } = opts;
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const giveUp = (reason: unknown) => {
        settle();
        this.notify("notifications/cancelled", { requestId: id });
        reject(reason);
      };
      const timer = this.#clock.setTimeout(() => giveUp(new RpcTimeout(method)), opts.timeoutMs);
      const onAbort = () => giveUp(signal?.reason);
      const settle = () => {
        this.#pending.delete(id);
        timer.cancel();
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        resolve: (value) => {
          settle();
          resolve(value);
        },
        reject: (err) => {
          settle();
          reject(err);
        },
      });
      this.#send({ id, method, params });
    });
  }

  notify(method: string, params?: Readonly<Record<string, unknown>>): void {
    this.#send({ method, ...(params === undefined ? {} : { params }) });
  }

  /** Ends the server: closes its input, and kills it when that is not enough. */
  close(): void {
    if (this.#ended) return;
    this.#end(new McpServerEnded("the MCP server was stopped"));
    this.#process.closeInput();
    this.#closeTimer = this.#clock.setTimeout(() => this.#process.kill(), CLOSE_MS);
  }

  #send(message: Record<string, unknown>): void {
    if (this.#ended) return;
    this.#process.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  #read(chunk: Buffer): void {
    let start = 0;
    while (!this.#ended) {
      const end = chunk.indexOf(10, start);
      const piece = chunk.subarray(start, end === -1 ? undefined : end);
      this.#size += piece.length;
      if (this.#size > MAX_MESSAGE_BYTES) {
        this.#chunks = [];
        this.#end(new McpServerEnded("the MCP server sent a far too large answer"));
        this.#process.kill();
        return;
      }
      this.#chunks.push(piece);
      if (end === -1) return;
      const line = Buffer.concat(this.#chunks).toString("utf8");
      this.#chunks = [];
      this.#size = 0;
      start = end + 1;
      this.#line(line);
    }
  }

  #line(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // Servers that print a greeting break the rules but work.
      return;
    }
    // One older revision (2025-03-26) allows several messages in one array.
    for (const one of Array.isArray(value) ? value : [value]) {
      const message = messageSchema.safeParse(one);
      if (message.success) this.#message(message.data);
    }
  }

  #message(message: Message): void {
    const { id, method } = message;
    if (id === undefined || id === null) return;
    if (method !== undefined) {
      // DeskOS offers servers nothing: no model, no folders, no questions to the owner.
      if (!this.answersRequests) return;
      this.#send(
        method === "ping"
          ? { id, result: {} }
          : { id, error: { code: METHOD_NOT_FOUND, message: "Method not found" } },
      );
      return;
    }
    const pending = typeof id === "number" ? this.#pending.get(id) : undefined;
    if (!pending) return;
    if (message.error) pending.reject(new RpcError(message.error.code, message.error.data));
    else pending.resolve(message.result);
  }

  #exit(code: number | null, error?: Error): void {
    this.#closeTimer?.cancel();
    this.#quit = !this.#ended && !error;
    this.#end(new McpServerEnded(exitReason(code, error)));
    this.#tellGone();
  }

  #end(why: McpServerEnded): void {
    if (this.#ended) return;
    this.#ended = why;
    for (const pending of [...this.#pending.values()]) pending.reject(why);
  }
}

/** Only the system's error code is kept: the message holds the whole command. */
function exitReason(code: number | null, error?: Error): string {
  if (error) {
    const { code: why } = error as { code?: unknown };
    const known = typeof why === "string" && /^[A-Z0-9_]{1,40}$/.test(why);
    return `could not start the MCP server${known ? ` (${why})` : ""}`;
  }
  return `the MCP server stopped${code === null ? "" : ` (exit code ${code})`}`;
}
