import { type Clock, ConnectorFailure, systemClock } from "@deskos/core";
import type { z } from "zod";
import type { Endpoint, Write } from "./endpoints.ts";

const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const DEFAULT_RETRY_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;
/** How deep an error's nested codes are read. */
const MAX_CODES = 5;
/** Ids that stay the same when an item moves to another folder. */
const STABLE_IDS = 'IdType="ImmutableId"';

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface GraphClientOptions {
  /**
   * An access token, null when nobody signed in. `refused` is one Microsoft
   * just answered 401 to, so another is needed.
   */
  token: (opts: { refused?: string }) => Promise<string | null>;
  fetch?: HttpFetch;
  clock?: Clock;
  /** Lets `post` send. Off by default: the client can then only read, whoever asks. */
  writes?: boolean;
}

type Call = Endpoint<unknown> | Write;

/** A failed call. Messages never quote the response body, which is untrusted. */
export class GraphFailure extends ConnectorFailure {
  /** Null when there was no usable answer at all. */
  readonly httpStatus: number | null;
  /** Graph's words for what went wrong, the general one first. */
  readonly codes: readonly string[];

  constructor(
    status: "unauthorized" | "rate_limited" | "error",
    message: string,
    opts: {
      httpStatus?: number;
      codes?: readonly string[];
      retryAfterMs?: number;
      uncertain?: boolean;
    } = {},
  ) {
    const { httpStatus: _, codes: __, ...rest } = opts;
    super(status, message, rest);
    this.name = "GraphFailure";
    this.httpStatus = opts.httpStatus ?? null;
    this.codes = opts.codes ?? [];
  }

  /** The link for the next round is too old or was dropped: read everything again. */
  get linkEnded(): boolean {
    return this.httpStatus === 410 || this.codes.some((c) => /^(?:syncState|resync)/i.test(c));
  }
}

/**
 * Client for Microsoft Graph. It can only send GET, unless it was made with
 * `writes`, only to Graph, and follows no redirects. When reading, a refused
 * token is replaced once. Nothing else is retried: failures say how long to
 * wait and the sync engine decides.
 */
export class GraphClient {
  readonly #token: GraphClientOptions["token"];
  readonly #fetch: HttpFetch;
  readonly #clock: Clock;
  /** Whether `post` sends anything. */
  readonly writes: boolean;
  #limitedUntil = 0;

  constructor(opts: GraphClientOptions) {
    this.#token = opts.token;
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#clock = opts.clock ?? systemClock;
    this.writes = opts.writes ?? false;
  }

  async get<T>(endpoint: Endpoint<T>, signal: AbortSignal): Promise<T> {
    const token = await this.#ready(signal);
    let res = await this.#send(endpoint, token, signal);
    if (res.status === 401) {
      await discard(res);
      res = await this.#send(endpoint, await this.#readToken({ refused: token }), signal);
    }
    if (res.status !== 200) throw await this.#failure(res, endpoint, signal);
    return parseBody(endpoint, await readText(res, MAX_BODY_BYTES, signal));
  }

  /**
   * Sends one write, once: never again after a failure. Only `Connector.act`
   * may call this, with what the owner approved.
   */
  async post(write: Write, signal: AbortSignal): Promise<void> {
    if (!this.writes) {
      throw new GraphFailure("error", "writing to Microsoft is turned off for this connector");
    }
    const token = await this.#ready(signal);
    let res: Response;
    try {
      res = await this.#send(write, token, signal);
    } catch (err) {
      throw err instanceof GraphFailure ? unsure(err) : err;
    }
    // Accepted. Nothing comes with it, and nothing more is ever said here.
    if (res.status === 202) return discard(res);
    const failure = await this.#failure(res, write, signal);
    // Microsoft broke off, or gave an answer that is neither a yes nor a no.
    throw res.status >= 500 || res.status < 300 ? unsure(failure) : failure;
  }

  async #ready(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const wait = this.#limitedUntil - this.#clock.now();
    if (wait > 0) {
      throw new GraphFailure("rate_limited", "Microsoft rate limit reached", {
        retryAfterMs: wait,
      });
    }
    return this.#readToken({});
  }

  async #readToken(opts: { refused?: string }): Promise<string> {
    const token = await this.#token(opts);
    if (token === null) throw new GraphFailure("unauthorized", "not signed in to Microsoft");
    return token;
  }

  async #send(call: Call, token: string, signal: AbortSignal): Promise<Response> {
    const isWrite = "body" in call;
    try {
      return await this.#fetch(call.url, {
        method: isWrite ? "POST" : "GET",
        ...(isWrite ? { body: call.body } : {}),
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          prefer: [STABLE_IDS, ...(isWrite ? [] : call.prefer)].join(", "),
          ...(isWrite ? { "content-type": "text/plain" } : {}),
          "user-agent": "DeskOS",
        },
        redirect: "manual",
        signal,
      });
    } catch (err) {
      throw networkFailure(err, signal);
    }
  }

  async #failure(res: Response, call: Call, signal: AbortSignal): Promise<GraphFailure> {
    const httpStatus = res.status;
    const body = await readText(res, MAX_ERROR_BYTES, signal).catch(() => {
      signal.throwIfAborted();
      return "";
    });
    const codes = readCodes(body);
    const about = { httpStatus, codes };
    if (httpStatus === 401) {
      return new GraphFailure(
        "unauthorized",
        "Microsoft refused the sign-in: sign in again",
        about,
      );
    }
    const asked = Number(res.headers.get("retry-after") ?? Number.NaN);
    const told = Number.isFinite(asked) && asked > 0;
    // An overloaded service says when to come back the same way a limit does.
    if (httpStatus === 429 || (httpStatus === 503 && told)) {
      const retryAfterMs = Math.min(
        MAX_RETRY_MS,
        told ? Math.ceil(asked * 1000) : DEFAULT_RETRY_MS,
      );
      this.#limitedUntil = this.#clock.now() + retryAfterMs;
      const why = httpStatus === 429 ? "Microsoft rate limit reached" : "Microsoft asks to wait";
      return new GraphFailure("rate_limited", why, { ...about, retryAfterMs });
    }
    if (codes.includes("MailboxNotEnabledForRESTAPI")) {
      return new GraphFailure("error", "this Microsoft account has no Outlook mailbox", about);
    }
    const why = codes[0] === undefined ? "" : ` (${codes[0]})`;
    return new GraphFailure(
      "error",
      `Microsoft answered ${httpStatus}${why} for ${call.label}`,
      about,
    );
  }
}

/** It may have been done before things went wrong. Sending it again could do it twice. */
function unsure({ message, httpStatus, codes }: GraphFailure): GraphFailure {
  return new GraphFailure(
    "error",
    `${message}. It may have been sent anyway: look in your sent mail before trying again`,
    { uncertain: true, codes, ...(httpStatus === null ? {} : { httpStatus }) },
  );
}

/** The error's code and the more specific ones inside it. Anything unlike a word is dropped. */
function readCodes(text: string): string[] {
  const codes: string[] = [];
  let error = field(parseJson(text), "error");
  for (let depth = 0; depth < MAX_CODES && error !== undefined; depth++) {
    const code = field(error, "code");
    if (typeof code === "string" && /^[A-Za-z][\w.]{0,63}$/.test(code)) codes.push(code);
    // Microsoft's own pages spell it both ways.
    error = field(error, "innerError") ?? field(error, "innererror");
  }
  return codes;
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

function parseBody<T>(endpoint: Endpoint<T>, text: string): T {
  const parsed = endpoint.schema.safeParse(parseJson(text));
  if (parsed.success) return parsed.data;
  throw new GraphFailure(
    "error",
    `Microsoft sent an answer DeskOS cannot read for ${endpoint.label}: ${where(parsed.error)}`,
    { httpStatus: 200 },
  );
}

/** Field names only, never values. */
function where(error: z.ZodError): string {
  const paths = error.issues.map((i) => i.path.map(String).join(".") || "all of it");
  return [...new Set(paths)].slice(0, 3).join(", ");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readText(res: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  if (!res.body) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for await (const chunk of res.body) {
      size += chunk.byteLength;
      // Leaving the loop cancels the rest of the download.
      if (size > maxBytes) {
        throw new GraphFailure("error", "Microsoft sent a far too large answer", {
          httpStatus: res.status,
        });
      }
      text += decoder.decode(chunk, { stream: true });
    }
  } catch (err) {
    if (err instanceof GraphFailure) throw err;
    throw networkFailure(err, signal);
  }
  return text + decoder.decode();
}

/** Lets the connection go. A body that already failed has nothing left to release. */
async function discard(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {});
}

/** Only the system's error code is kept: the message could carry request details. */
function networkFailure(err: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason;
  const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
  const code = typeof cause?.code === "string" && /^[A-Z_]{1,40}$/.test(cause.code);
  return new GraphFailure("error", `could not reach Microsoft${code ? ` (${cause?.code})` : ""}`);
}
