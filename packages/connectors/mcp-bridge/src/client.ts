import { type Clock, systemClock, type TimerHandle } from "@deskos/core";
import { z } from "zod";
import { CLOSE_MS, Connection, RpcError, RpcTimeout } from "./connection.ts";
import type { Endpoint } from "./endpoints.ts";
import { McpFailure, McpServerEnded } from "./failure.ts";
import type { ServerProcess } from "./process.ts";
import {
  discoverSchema,
  initializeSchema,
  type ServerCapabilities,
  unsupportedVersionSchema,
} from "./schemas.ts";

/** The revision without a handshake: each request says who asks and in which version. */
const MODERN = "2026-07-28";
/** Revisions that start with `initialize`, newest first. */
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const CLIENT = { name: "DeskOS", version: "0.0.0" };
const META = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientInfo": CLIENT,
  "io.modelcontextprotocol/clientCapabilities": {},
};
const UNSUPPORTED_VERSION = -32022;
/** Errors only a modern server sends: a header mismatch, and a client that can do too little. */
const MODERN_ERRORS = new Set([-32020, -32021]);

/** How long a server may keep quiet before DeskOS tries the older handshake as well. */
const PROBE_MS = 5000;
/** A launcher may download the server first. */
const START_MS = 90_000;
const REQUEST_MS = 60_000;
/** A server nobody asks anything is stopped. */
const IDLE_MS = 60_000;

/** What a server says it has. */
export interface Offers {
  readonly resources: boolean;
  readonly tools: boolean;
}

export interface McpClientOptions {
  /** May look up what the server needs first. A failure is handed to whoever asked. */
  start: () => ServerProcess | Promise<ServerProcess>;
  /** The tools the owner listed. No other is ever called, whatever the server says about it. */
  tools?: Iterable<string>;
  clock?: Clock;
}

interface Session {
  readonly connection: Connection;
  readonly modern: boolean;
  readonly capabilities: ServerCapabilities;
}

/** A server that was started, and the session with it once both sides agreed. */
interface Opening {
  readonly session: Promise<Session>;
  connection: Connection | null;
  state: "starting" | "ready" | "failed";
  /** Nobody wants it any more, even if it is not running yet. */
  closed: boolean;
}

/**
 * Client for one MCP server on this machine. It starts the server when
 * something is asked, stops it when it has been idle, and starts another
 * when one died. It can list and read resources, list tools, and call the
 * tools the owner allowed. Nothing is retried: the sync engine decides.
 * Design: DECISIONS.md "MCP bridge: protocol and client (M4-T05, part 1)".
 */
export class McpClient {
  readonly #start: McpClientOptions["start"];
  readonly #tools: ReadonlySet<string>;
  readonly #clock: Clock;
  #open: Opening | null = null;
  #users = 0;
  #idle: TimerHandle | null = null;
  /** Servers whose process may still be there. */
  readonly #processes = new Set<Connection>();
  #over = false;

  constructor(opts: McpClientOptions) {
    this.#start = opts.start;
    this.#tools = new Set(opts.tools);
    this.#clock = opts.clock ?? systemClock;
  }

  async offers(signal: AbortSignal): Promise<Offers> {
    return this.#use(signal, async ({ capabilities }) => ({
      resources: isOffered(capabilities.resources),
      tools: isOffered(capabilities.tools),
    }));
  }

  /** `timeoutMs`: how long the server gets for its answer, its start not counted. */
  async get<T>(
    endpoint: Endpoint<T>,
    signal: AbortSignal,
    { timeoutMs = REQUEST_MS }: { timeoutMs?: number } = {},
  ): Promise<T> {
    const { method } = endpoint;
    if (method === "tools/call" && !this.#tools.has(String(endpoint.params.name))) {
      throw new McpFailure("this MCP tool is not on the connector's list of tools");
    }
    return this.#use(signal, async ({ connection, modern }) => {
      const params = modern ? { ...endpoint.params, _meta: META } : endpoint.params;
      let result: unknown;
      try {
        result = await connection.request(method, params, { timeoutMs, signal });
      } catch (err) {
        // It may be stuck for good. The next call starts a fresh one.
        if (err instanceof RpcTimeout) connection.close();
        if (err instanceof RpcError) throw refused(method, err);
        throw err;
      }
      return readResult(endpoint, result);
    });
  }

  /** Stops the server. The next call starts it again. */
  close(): void {
    this.#idle?.cancel();
    this.#idle = null;
    const open = this.#open;
    this.#open = null;
    if (open === null) return;
    open.closed = true;
    open.connection?.close();
  }

  /**
   * Stops the server for good, and waits until its process is gone: once
   * DeskOS has ended, nobody is left to kill one that does not stop.
   */
  async end(): Promise<void> {
    this.#over = true;
    const opening = this.#open?.session;
    this.close();
    const gone = (async () => {
      await opening?.catch(() => {});
      await Promise.all([...this.#processes].map((connection) => connection.gone));
    })();
    let timer: TimerHandle | undefined;
    const enough = new Promise<void>((resolve) => {
      timer = this.#clock.setTimeout(resolve, 2 * CLOSE_MS);
    });
    await Promise.race([gone, enough]);
    timer?.cancel();
  }

  async #use<T>(signal: AbortSignal, work: (session: Session) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    this.#idle?.cancel();
    this.#idle = null;
    this.#users++;
    try {
      return await work(await unlessAborted(this.#session(), signal));
    } finally {
      this.#users--;
      if (this.#users === 0 && this.#running() !== null) {
        this.#idle = this.#clock.setTimeout(() => this.close(), IDLE_MS);
      }
    }
  }

  #running(): Opening | null {
    const open = this.#open;
    if (open === null || open.state === "failed") return null;
    return open.state === "ready" && open.connection?.ended ? null : open;
  }

  /** The session with the running server, or with a new one when there is none. */
  #session(): Promise<Session> {
    const open = this.#running();
    if (open !== null) return open.session;
    const launch = async () => {
      if (this.#over || next.closed) throw new McpServerEnded("the MCP server was stopped");
      const connection = new Connection(await this.#start(), this.#clock);
      this.#processes.add(connection);
      void connection.gone.then(() => this.#processes.delete(connection));
      next.connection = connection;
      // Closed while what it needs was looked up.
      if (next.closed) connection.close();
      return connection;
    };
    // Started a step later, when `next` exists.
    const session = Promise.resolve().then(() => this.#negotiate(launch));
    const next: Opening = { session, connection: null, state: "starting", closed: false };
    this.#open = next;
    session.then(
      () => {
        next.state = "ready";
      },
      () => {
        next.state = "failed";
      },
    );
    return session;
  }

  async #negotiate(launch: () => Promise<Connection>): Promise<Session> {
    const first = await launch();
    try {
      return await this.#hello(first);
    } catch (err) {
      first.close();
      if (!first.quit) throw err;
    }
    // Some older servers may end over a question that comes before the handshake.
    const second = await launch();
    try {
      return begin(await this.#handshake(second));
    } catch (err) {
      second.close();
      throw err;
    }
  }

  /**
   * Finds out which protocol the server speaks, as the specification says:
   * the modern question first, and the handshake when it is refused or gets
   * no answer. A slow start looks like silence, so from then on both count.
   */
  async #hello(connection: Connection): Promise<Session> {
    const discovered = this.#discover(connection);
    let timer: TimerHandle | undefined;
    const quiet = new Promise<null>((resolve) => {
      timer = this.#clock.setTimeout(() => resolve(null), PROBE_MS);
    });
    const early = await Promise.race([discovered.catch(() => null), quiet]);
    timer?.cancel();
    if (early) return begin(early);
    const handshake = this.#handshake(connection);
    try {
      return begin(await Promise.any([discovered, handshake]));
    } catch (err) {
      // Neither worked. Why the handshake failed says more.
      throw err instanceof AggregateError ? err.errors[1] : err;
    }
  }

  /** Rejects when the server is an older one, or when nothing is known. */
  async #discover(connection: Connection): Promise<Session | McpFailure> {
    let versions: readonly string[];
    try {
      const result = await connection.request(
        "server/discover",
        { _meta: META },
        { timeoutMs: START_MS },
      );
      const { supportedVersions, capabilities } = discoverSchema.parse(result);
      if (supportedVersions.includes(MODERN)) return { connection, modern: true, capabilities };
      versions = supportedVersions;
    } catch (err) {
      if (!(err instanceof RpcError)) throw err;
      if (MODERN_ERRORS.has(err.code)) return refused("server/discover", err);
      if (err.code !== UNSUPPORTED_VERSION) throw err;
      versions = unsupportedVersionSchema.parse(err.data).supported;
    }
    if (versions.some(isLegacy)) throw new Error("the server asks for the handshake");
    return unknownVersion();
  }

  async #handshake(connection: Connection): Promise<Session> {
    connection.answersRequests = true;
    let result: unknown;
    try {
      result = await connection.request(
        "initialize",
        { protocolVersion: LEGACY[0], capabilities: {}, clientInfo: CLIENT },
        { timeoutMs: START_MS },
      );
    } catch (err) {
      throw err instanceof RpcError ? refused("initialize", err) : err;
    }
    const parsed = initializeSchema.safeParse(result);
    if (!parsed.success) throw unreadable("initialize", parsed.error);
    if (!isLegacy(parsed.data.protocolVersion)) throw unknownVersion();
    return { connection, modern: false, capabilities: parsed.data.capabilities };
  }
}

/** Settles how the two sides talk from here on. */
function begin(found: Session | McpFailure): Session {
  if (found instanceof McpFailure) throw found;
  found.connection.answersRequests = !found.modern;
  if (!found.modern) found.connection.notify("notifications/initialized");
  return found;
}

const isLegacy = (version: string) => (LEGACY as readonly string[]).includes(version);

const isOffered = (capability: unknown) => typeof capability === "object" && capability !== null;

function readResult<T>(endpoint: Endpoint<T>, result: unknown): T {
  const type = z.object({ resultType: z.string().default("complete") }).safeParse(result);
  if (type.data?.resultType === "input_required") {
    throw new McpFailure(
      `the MCP server asks for more input, which DeskOS does not give (${endpoint.method})`,
    );
  }
  if (!type.success || type.data.resultType !== "complete") {
    throw unreadable(endpoint.method, type.error);
  }
  const parsed = endpoint.schema.safeParse(result);
  if (!parsed.success) throw unreadable(endpoint.method, parsed.error);
  return parsed.data;
}

function refused(method: string, err: RpcError): McpFailure {
  return new McpFailure(`the MCP server answered error ${err.code} for ${method}`, err.code);
}

function unknownVersion(): McpFailure {
  return new McpFailure("the MCP server speaks no version of the protocol that DeskOS knows");
}

/** Field names only, never values. */
function unreadable(method: string, error: z.ZodError | undefined): McpFailure {
  const paths = (error?.issues ?? []).map((i) => i.path.map(String).join(".") || "all of it");
  const where = [...new Set(paths)].slice(0, 3).join(", ") || "resultType";
  return new McpFailure(`the MCP server sent an answer DeskOS cannot read for ${method}: ${where}`);
}

function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
