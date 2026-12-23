import { type Clock, ConnectorFailure, systemClock } from "@deskos/core";
import { z } from "zod";
import type { Endpoint } from "./endpoints.ts";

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
    opts: { httpStatus?: number; code?: string | null; retryAfterMs?: number } = {},
  ) {
    super(
      status,
      message,
      opts.retryAfterMs === undefined ? {} : { retryAfterMs: opts.retryAfterMs },
    );
    this.name = "SlackFailure";
    this.httpStatus = opts.httpStatus ?? null;
    this.code = opts.code ?? null;
  }
}

/** One answer of Slack's: what it says, or the word for why not. */
type Answer =
  | { readonly ok: true; readonly body: unknown }
  | {
      readonly ok: false;
      readonly httpStatus: number;
      readonly code: string | null;
      readonly retryAfter: string | null;
    };

/**
 * Read-only client for Slack's Web API: it can only send GET, only to
 * slack.com, and follows no redirects. A refused token is replaced once.
 * Nothing else is retried: failures say how long to wait and the sync engine
 * decides.
 */
export class SlackClient {
  readonly #token: SlackClientOptions["token"];
  readonly #fetch: HttpFetch;
  readonly #clock: Clock;
  /** Slack counts each method on its own, so one that is limited does not hold up the others. */
  readonly #limitedUntil = new Map<string, number>();
  #granted: ReadonlySet<string> | null = null;

  constructor(opts: SlackClientOptions) {
    this.#token = opts.token;
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#clock = opts.clock ?? systemClock;
  }

  /** The permissions Slack named with its last good answer. Null when it named none. */
  get granted(): ReadonlySet<string> | null {
    return this.#granted;
  }

  async get<T>(endpoint: Endpoint<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const wait = (this.#limitedUntil.get(endpoint.method) ?? 0) - this.#clock.now();
    if (wait > 0) throw rateLimited(endpoint, wait);
    const token = await this.#token({});
    if (token === null) throw new SlackFailure("unauthorized", "not connected to Slack");
    let answer = await this.#ask(endpoint, token, signal);
    if (!answer.ok && isRefusal(answer)) {
      const other = await this.#token({ refused: token });
      if (other !== null && other !== token) answer = await this.#ask(endpoint, other, signal);
    }
    if (!answer.ok) throw this.#failure(answer, endpoint);
    return parseBody(endpoint, answer.body);
  }

  async #ask(endpoint: Endpoint<unknown>, token: string, signal: AbortSignal): Promise<Answer> {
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
    const search = new URLSearchParams(endpoint.query).toString();
    let res: Response;
    try {
      res = await this.#fetch(
        `${SLACK_API}${endpoint.method}${search === "" ? "" : `?${search}`}`,
        {
          method: "GET",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
            "user-agent": "DeskOS",
          },
          redirect: "manual",
          signal,
        },
      );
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
    if (good && !said.success) throw unreadable(endpoint, "ok");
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

  #failure(answer: Extract<Answer, { ok: false }>, endpoint: Endpoint<unknown>): SlackFailure {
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

function rateLimited(
  endpoint: Endpoint<unknown>,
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

function unreadable(endpoint: Endpoint<unknown>, where: string): SlackFailure {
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
