import { type Clock, ConnectorFailure, systemClock } from "@deskos/core";
import { z } from "zod";
import type { Endpoint, Write } from "./endpoints.ts";

/** The only address a token is ever sent to. */
const SLACK_API = "https://slack.com/api/";
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const DEFAULT_RETRY_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;
const TOKEN_ERRORS = new Set([
  "account_inactive",
  "invalid_auth",
  "not_authed",
  "token_expired",
  "token_revoked",
]);
/** Bot, app, workflow, and refresh tokens: none of them reads as the owner. */
const OTHER_TOKEN = /^(?:xoxe\.)?(?:xoxb|xapp|xwfp|xoxe)-/;
/** With these Slack does not rule out that it was done. */
const UNSURE_ERRORS = new Set(["fatal_error", "internal_error", "service_unavailable"]);
const LIMIT_ERRORS = new Set(["ratelimited", "rate_limited"]);

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface SlackClientOptions {
  /**
   * A user token, null when not connected. `refused` is one Slack just
   * refused, so another is needed: null or the same one when there is none.
   */
  token: (opts: { refused?: string }) => Promise<string | null>;
  fetch?: HttpFetch;
  clock?: Clock;
  /** Lets `post` send. Off by default: the client can then only read, whoever asks. */
  writes?: boolean;
}

/** A failed call. Messages never quote the response body, which is untrusted. */
export class SlackFailure extends ConnectorFailure {
  /** Null when there was no usable answer at all. Slack reports most errors with a 200. */
  readonly httpStatus: number | null;
  /** Slack's short word for what went wrong (`channel_not_found`), when it gave one. */
  readonly code: string | null;

  constructor(
    status: "unauthorized" | "rate_limited" | "error",
    message: string,
    opts: {
      httpStatus?: number;
      code?: string | null;
      retryAfterMs?: number;
      uncertain?: boolean;
    } = {},
  ) {
    const { httpStatus: _, code: __, ...rest } = opts;
    super(status, message, rest);
    this.name = "SlackFailure";
    this.httpStatus = opts.httpStatus ?? null;
    this.code = opts.code ?? null;
  }
}

type Call = Endpoint<unknown> | Write<unknown>;

interface Refusal {
  readonly ok: false;
  readonly httpStatus: number;
  readonly code: string | null;
  readonly retryAfter: string | null;
}
/** One answer of Slack's: what it says, or the word for why not. */
type Answer = { readonly ok: true; readonly body: unknown } | Refusal;

/**
 * Client for Slack's Web API. It can only send GET, unless it was made with
 * `writes`, only to slack.com, and follows no redirects. When reading, a
 * refused token is replaced once. Nothing else is retried: failures say how
 * long to wait and the sync engine decides.
 */
export class SlackClient {
  readonly #token: SlackClientOptions["token"];
  readonly #fetch: HttpFetch;
  readonly #clock: Clock;
  /** Whether `post` sends anything. */
  readonly writes: boolean;
  /** Slack counts each method on its own, so one that is limited does not hold up the others. */
  readonly #limitedUntil = new Map<string, number>();
  #granted: ReadonlySet<string> | null = null;

  constructor(opts: SlackClientOptions) {
    this.#token = opts.token;
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#clock = opts.clock ?? systemClock;
    this.writes = opts.writes ?? false;
  }

  /** The permissions Slack named with its last good answer. Null when it named none. */
  get granted(): ReadonlySet<string> | null {
    return this.#granted;
  }

  async get<T>(endpoint: Endpoint<T>, signal: AbortSignal): Promise<T> {
    const token = await this.#ready(endpoint, signal);
    let answer = await this.#ask(endpoint, token, signal);
    if (!answer.ok && isRefusal(answer)) {
      const other = await this.#token({ refused: token });
      if (other !== null && other !== token) answer = await this.#ask(endpoint, other, signal);
    }
    if (!answer.ok) throw this.#failure(answer, endpoint);
    return parseBody(endpoint, answer.body);
  }

  /**
   * Sends one write, once: never again after a failure. Null when Slack did it
   * but its answer cannot be read. Only `Connector.act` may call this, with
   * what the owner approved.
   */
  async post<T>(write: Write<T>, signal: AbortSignal): Promise<T | null> {
    if (!this.writes) {
      throw new SlackFailure("error", "writing to Slack is turned off for this connector");
    }
    const token = await this.#ready(write, signal);
    let answer: Answer;
    try {
      answer = await this.#ask(write, token, signal);
    } catch (err) {
      // An unusable token is found before anything is sent. All else can come after it.
      throw err instanceof SlackFailure && err.status === "error" ? unsure(err) : err;
    }
    if (answer.ok) return write.schema.safeParse(answer.body).data ?? null;
    const failure = this.#failure(answer, write);
    throw maybeDone(answer) ? unsure(failure) : failure;
  }

  async #ready(call: Call, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const wait = (this.#limitedUntil.get(call.method) ?? 0) - this.#clock.now();
    if (wait > 0) throw rateLimited(call, wait);
    const token = await this.#token({});
    if (token === null) throw new SlackFailure("unauthorized", "not connected to Slack");
    return token;
  }

  async #ask(call: Call, token: string, signal: AbortSignal): Promise<Answer> {
    // Checked here because fetch would quote the whole header in its error.
    if (!/^[\x21-\x7e]+$/.test(token)) {
      throw new SlackFailure("unauthorized", "the Slack token has characters no token can have");
    }
    if (OTHER_TOKEN.test(token)) {
      throw new SlackFailure(
        "unauthorized",
        "this is not a user token: use the one that starts with xoxp-",
      );
    }
    const headers = {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      "user-agent": "DeskOS",
    };
    const search = "body" in call ? "" : new URLSearchParams(call.query).toString();
    const url = `${SLACK_API}${call.method}${search === "" ? "" : `?${search}`}`;
    let res: Response;
    try {
      res = await this.#fetch(url, {
        ...("body" in call
          ? {
              method: "POST",
              headers: { ...headers, "content-type": "application/json; charset=utf-8" },
              body: JSON.stringify(call.body),
            }
          : { method: "GET", headers }),
        redirect: "manual",
        signal,
      });
    } catch (err) {
      throw networkFailure(err, signal);
    }
    const good = res.status === 200;
    const text = await readText(res, good ? MAX_BODY_BYTES : MAX_ERROR_BYTES, signal).catch(
      (err: unknown) => {
        // The status of a bad answer says enough without its body.
        if (good || signal.aborted) throw err;
        return "";
      },
    );
    const body = parseJson(text);
    const said = z.object({ ok: z.boolean(), error: z.unknown().optional() }).safeParse(body);
    if (good && !said.success) throw unreadable(call, "ok");
    if (good && said.data?.ok) {
      this.#granted = readScopes(res.headers.get("x-oauth-scopes"));
      return { ok: true, body };
    }
    return {
      ok: false,
      httpStatus: res.status,
      code: readCode(said.data?.error),
      retryAfter: res.headers.get("retry-after"),
    };
  }

  #failure(answer: Refusal, endpoint: Call): SlackFailure {
    const { httpStatus, code } = answer;
    const about = { httpStatus, code };
    if (isRefusal(answer)) {
      return new SlackFailure("unauthorized", "Slack refused the token: connect again", about);
    }
    if (httpStatus === 429 || (code !== null && LIMIT_ERRORS.has(code))) {
      const seconds = Number(answer.retryAfter ?? Number.NaN);
      const asked = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_RETRY_MS;
      const retryAfterMs = Math.min(MAX_RETRY_MS, Math.ceil(asked));
      this.#limitedUntil.set(endpoint.method, this.#clock.now() + retryAfterMs);
      return rateLimited(endpoint, retryAfterMs, about);
    }
    if (code === "missing_scope") {
      const needs = endpoint.scopes.length === 0 ? "" : ` (it takes ${endpoint.scopes.join(", ")})`;
      return new SlackFailure(
        "error",
        `the Slack app lacks a permission for ${endpoint.method}${needs}`,
        about,
      );
    }
    const what = code ?? String(httpStatus);
    return new SlackFailure("error", `Slack answered ${what} for ${endpoint.method}`, about);
  }
}

function isRefusal(answer: { httpStatus: number; code: string | null }): boolean {
  return answer.httpStatus === 401 || (answer.code !== null && TOKEN_ERRORS.has(answer.code));
}

/** Whether a refused write may have been done: Slack broke off, or gave no reason. */
function maybeDone({ httpStatus, code }: Refusal): boolean {
  if (code === null) return httpStatus >= 500 || httpStatus < 300;
  return httpStatus >= 500 || UNSURE_ERRORS.has(code);
}

/** The message may be there before things went wrong. Sending it again could do it twice. */
function unsure(failure: SlackFailure): SlackFailure {
  const { message, httpStatus, code } = failure;
  return new SlackFailure(
    "error",
    `${message}. It may have been sent anyway: look in Slack before trying again`,
    { uncertain: true, code, ...(httpStatus === null ? {} : { httpStatus }) },
  );
}

function rateLimited(
  endpoint: Call,
  retryAfterMs: number,
  about: { httpStatus?: number; code?: string | null } = {},
): SlackFailure {
  return new SlackFailure("rate_limited", `Slack rate limit reached for ${endpoint.method}`, {
    ...about,
    retryAfterMs,
  });
}

/** Slack's codes are lower-case words. Anything else is dropped. */
function readCode(value: unknown): string | null {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null;
}

function readScopes(header: string | null): ReadonlySet<string> | null {
  const scopes = (header ?? "").split(",").map((scope) => scope.trim());
  const named = scopes.filter((scope) => scope !== "");
  return named.length === 0 ? null : new Set(named);
}

function parseBody<T>(endpoint: Endpoint<T>, body: unknown): T {
  const parsed = endpoint.schema.safeParse(body);
  if (parsed.success) return parsed.data;
  // Field names only, never values.
  const paths = parsed.error.issues.map((i) => i.path.map(String).join(".") || "all of it");
  throw unreadable(endpoint, [...new Set(paths)].slice(0, 3).join(", "));
}

function unreadable(endpoint: Call, where: string): SlackFailure {
  return new SlackFailure(
    "error",
    `Slack sent an answer DeskOS cannot read for ${endpoint.method}: ${where}`,
    { httpStatus: 200 },
  );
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
        throw new SlackFailure("error", "Slack sent a far too large answer", {
          httpStatus: res.status,
        });
      }
      text += decoder.decode(chunk, { stream: true });
    }
  } catch (err) {
    if (err instanceof SlackFailure) throw err;
    throw networkFailure(err, signal);
  }
  return text + decoder.decode();
}

/** Only the system's error code is kept: the message could carry request details. */
function networkFailure(err: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason;
  const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
  const code = typeof cause?.code === "string" && /^[A-Z_]{1,40}$/.test(cause.code);
  return new SlackFailure("error", `could not reach Slack${code ? ` (${cause?.code})` : ""}`);
}
