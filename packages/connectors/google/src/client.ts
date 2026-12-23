import { type Clock, ConnectorFailure, systemClock } from "@deskos/core";
import type { z } from "zod";
import type { Endpoint } from "./endpoints.ts";

const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const DEFAULT_RETRY_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;
const LIMIT_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "dailyLimitExceeded",
]);
const API_OFF_REASONS = new Set(["accessNotConfigured", "SERVICE_DISABLED"]);

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface GoogleClientOptions {
  /**
   * An access token, null when nobody signed in. `refused` is one Google just
   * answered 401 to, so another is needed.
   */
  token: (opts: { refused?: string }) => Promise<string | null>;
  fetch?: HttpFetch;
  clock?: Clock;
}

/** A failed call. Messages never quote the response body, which is untrusted. */
export class GoogleFailure extends ConnectorFailure {
  /** Null when there was no usable answer at all. */
  readonly httpStatus: number | null;
  /** Google's short word for what went wrong (`fullSyncRequired`), when it gave one. */
  readonly reason: string | null;

  constructor(
    status: "unauthorized" | "rate_limited" | "error",
    message: string,
    opts: { httpStatus?: number; reason?: string | null; retryAfterMs?: number } = {},
  ) {
    super(
      status,
      message,
      opts.retryAfterMs === undefined ? {} : { retryAfterMs: opts.retryAfterMs },
    );
    this.name = "GoogleFailure";
    this.httpStatus = opts.httpStatus ?? null;
    this.reason = opts.reason ?? null;
  }
}

/**
 * Read-only client for Google's APIs: it can only send GET, only to the API
 * addresses in `endpoints.ts`, and follows no redirects. A refused token is replaced once.
 * Nothing else is retried: failures say how long to wait and the sync engine
 * decides.
 */
export class GoogleClient {
  readonly #token: GoogleClientOptions["token"];
  readonly #fetch: HttpFetch;
  readonly #clock: Clock;
  #limitedUntil = 0;

  constructor(opts: GoogleClientOptions) {
    this.#token = opts.token;
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#clock = opts.clock ?? systemClock;
  }

  async get<T>(endpoint: Endpoint<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const wait = this.#limitedUntil - this.#clock.now();
    if (wait > 0) {
      throw new GoogleFailure("rate_limited", "Google rate limit reached", { retryAfterMs: wait });
    }
    const token = await this.#readToken({});
    let res = await this.#send(endpoint, token, signal);
    if (res.status === 401) {
      await discard(res);
      res = await this.#send(endpoint, await this.#readToken({ refused: token }), signal);
    }
    if (res.status !== 200) throw await this.#failure(res, endpoint, signal);
    return parseBody(endpoint, await readText(res, MAX_BODY_BYTES, signal));
  }

  async #readToken(opts: { refused?: string }): Promise<string> {
    const token = await this.#token(opts);
    if (token === null) throw new GoogleFailure("unauthorized", "not signed in to Google");
    return token;
  }

  async #send(endpoint: Endpoint<unknown>, token: string, signal: AbortSignal): Promise<Response> {
    try {
      return await this.#fetch(urlOf(endpoint), {
        method: "GET",
        headers: {
          accept: endpoint.text ? "text/plain" : "application/json",
          authorization: `Bearer ${token}`,
          "user-agent": "DeskOS",
        },
        redirect: "manual",
        signal,
      });
    } catch (err) {
      throw networkFailure(err, signal);
    }
  }

  async #failure(
    res: Response,
    endpoint: Endpoint<unknown>,
    signal: AbortSignal,
  ): Promise<GoogleFailure> {
    const httpStatus = res.status;
    const body = await readText(res, MAX_ERROR_BYTES, signal).catch(() => {
      signal.throwIfAborted();
      return "";
    });
    const reasons = readReasons(body);
    const about = { httpStatus, reason: reasons[0] ?? null };
    if (httpStatus === 401) {
      return new GoogleFailure("unauthorized", "Google refused the sign-in: sign in again", about);
    }
    if (httpStatus === 429 || (httpStatus === 403 && reasons.some((r) => LIMIT_REASONS.has(r)))) {
      const seconds = Number(res.headers.get("retry-after") ?? Number.NaN);
      const asked = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_RETRY_MS;
      const retryAfterMs = Math.min(MAX_RETRY_MS, Math.ceil(asked));
      this.#limitedUntil = this.#clock.now() + retryAfterMs;
      return new GoogleFailure("rate_limited", "Google rate limit reached", {
        ...about,
        retryAfterMs,
      });
    }
    if (httpStatus === 403 && reasons.some((r) => API_OFF_REASONS.has(r))) {
      return new GoogleFailure(
        "error",
        `the ${endpoint.api} is not turned on in your Google Cloud project`,
        about,
      );
    }
    const why = about.reason === null ? "" : ` (${about.reason})`;
    return new GoogleFailure(
      "error",
      `Google answered ${httpStatus}${why} for ${endpoint.label ?? endpoint.path}`,
      about,
    );
  }
}

function urlOf({ origin, path, query }: Endpoint<unknown>): string {
  const search = new URLSearchParams(query).toString();
  return origin + path + (search === "" ? "" : `?${search}`);
}

/** The error's reason words, from both shapes Google uses. Anything unlike a word is dropped. */
function readReasons(text: string): string[] {
  const error = (parseJson(text) as { error?: { errors?: unknown; details?: unknown } } | null)
    ?.error;
  return [error?.errors, error?.details]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .map((entry: { reason?: unknown } | null) => entry?.reason)
    .filter((r): r is string => typeof r === "string" && /^[A-Za-z_]{1,64}$/.test(r));
}

function parseBody<T>(endpoint: Endpoint<T>, text: string): T {
  const parsed = endpoint.schema.safeParse(endpoint.text ? text : parseJson(text));
  if (parsed.success) return parsed.data;
  throw new GoogleFailure(
    "error",
    `Google sent an answer DeskOS cannot read for ${endpoint.label ?? endpoint.path}: ${where(parsed.error)}`,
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
        throw new GoogleFailure("error", "Google sent a far too large answer", {
          httpStatus: res.status,
        });
      }
      text += decoder.decode(chunk, { stream: true });
    }
  } catch (err) {
    if (err instanceof GoogleFailure) throw err;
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
  return new GoogleFailure("error", `could not reach Google${code ? ` (${cause?.code})` : ""}`);
}
