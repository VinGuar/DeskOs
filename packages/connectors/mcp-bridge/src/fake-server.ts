import type { ServerProcess } from "./process.ts";

/** A request as a scripted server got it. */
export interface Asked {
  readonly id: number;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/** What it says back: a result, an error, or nothing at all. */
export type Said =
  | { readonly result: unknown }
  | { readonly error: { code: number; message?: string; data?: unknown } }
  | null;

/** A scripted MCP server for tests: no process, everything it was sent is kept. */
export class FakeServer implements ServerProcess {
  readonly #answer: (asked: Asked, server: FakeServer) => Said;
  /** Every message it got, in order. */
  readonly got: Record<string, unknown>[] = [];
  inputClosed = false;
  killed = false;
  /** Ends when its input does, as a server should. */
  polite = true;
  #output: (chunk: Buffer) => void = () => {};
  #exit: (code: number | null, error?: Error) => void = () => {};

  constructor(answer: (asked: Asked, server: FakeServer) => Said) {
    this.#answer = answer;
  }

  get methods(): unknown[] {
    return this.got.map((m) => m.method);
  }

  write(text: string): void {
    if (!text.endsWith("\n") || text.indexOf("\n") !== text.length - 1) {
      throw new Error("one message per line");
    }
    const message = JSON.parse(text) as Record<string, unknown>;
    this.got.push(message);
    if (typeof message.id !== "number" || typeof message.method !== "string") return;
    const asked = message as unknown as Asked;
    queueMicrotask(() => {
      const said = this.#answer(asked, this);
      if (said !== null) this.say({ id: asked.id, ...said });
    });
  }

  say(message: Record<string, unknown>): void {
    this.print(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  print(text: string | Buffer): void {
    this.#output(Buffer.from(text));
  }

  exit(code: number | null, error?: Error): void {
    this.#exit(code, error);
  }

  onOutput(cb: (chunk: Buffer) => void): void {
    this.#output = cb;
  }

  onExit(cb: (code: number | null, error?: Error) => void): void {
    this.#exit = cb;
  }

  closeInput(): void {
    this.inputClosed = true;
    if (this.polite) queueMicrotask(() => this.exit(0));
  }

  kill(): void {
    this.killed = true;
    queueMicrotask(() => this.exit(null));
  }
}

const CAPABILITIES = { resources: {}, tools: {} };

/** Speaks the 2026-07-28 revision. */
export function modernServer(answer: (asked: Asked, server: FakeServer) => Said): FakeServer {
  return new FakeServer((asked, server) => {
    if (asked.method === "server/discover") {
      return {
        result: {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: CAPABILITIES,
          ttlMs: 0,
          cacheScope: "public",
        },
      };
    }
    if (asked.method === "initialize") return { error: { code: -32601 } };
    return answer(asked, server);
  });
}

/** Speaks a revision with the handshake. */
export function legacyServer(
  answer: (asked: Asked, server: FakeServer) => Said,
  version = "2025-11-25",
): FakeServer {
  return new FakeServer((asked, server) => {
    if (asked.method === "initialize") {
      return { result: { protocolVersion: version, capabilities: CAPABILITIES } };
    }
    if (asked.method === "server/discover") return { error: { code: -32601 } };
    return answer(asked, server);
  });
}
