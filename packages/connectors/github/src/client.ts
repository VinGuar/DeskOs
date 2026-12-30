import { type Clock, ConnectorFailure, systemClock } from "@deskos/core";
import type { z } from "zod";
import type { Endpoint, Query, Write } from "./endpoints.ts";

export const GITHUB_API = "https://api.github.com";
export const GITHUB_API_VERSION = "2026-03-10";

const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;
/** GitHub's advice when a rate limit answer does not say how long to wait. */
const DEFAULT_RETRY_MS = 60_000;
/** The primary limit resets hourly. A longer wait would only mean this machine's clock is off. */
const MAX_RESET_MS = 3_600_000;

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface GitHubClientOptions {
  /** Asked before every request, so a replaced token works at once. Empty means not connected. */
  token: () => Promise<string | null | undefined>;
  fetch?: HttpFetch;
  clock?: Clock;
  /** For GitHub Enterprise Server and tests. https, or http on this machine only. */
  baseUrl?: string;
  /** Lets `post` send. Off by default: the client can then only read, whoever asks. */
  writes?: boolean;
}

export interface FetchOptions {
  signal: AbortSignal;
  /** From an earlier `Fetched`. Unchanged content costs nothing against the rate limit. */
  etag?: string;
  /** `next` from the previous page of the same endpoint. */
  page?: string;
}

export type Fetched<T> =
  | { readonly changed: false }
  | {
      readonly changed: true;
      readonly data: T;
      readonly etag: string | null;
      /** URL of the next page, null on the last one. */
      readonly next: string | null;
    };

/** A failed call. Messages never quote the response body, which is untrusted. */
export class GitHubFailure extends ConnectorFailure {
  /** Null when there was no usable answer at all. */
  readonly httpStatus: number | null;

  constructor(
    status: "unauthorized" | "rate_limited" | "error",
    message: string,
    opts: { httpStatus?: number; retryAfterMs?: number; uncertain?: boolean } = {},
  ) {
    const { httpStatus: _, ...rest } = opts;
    super(status, message, rest);
    this.name = "GitHubFailure";
    this.httpStatus = opts.httpStatus ?? null;
  }
}

/**
 * GitHub client: REST, and GraphQL queries for what REST does not say. It can
 * only read, unless it was made with `writes`.
 * The token goes to the configured origin and nowhere else, whatever a
 * redirect or a page link says. It never retries: failures say how long to
 * wait and the sync engine decides.
 */
export class GitHubClient {
  readonly #token: GitHubClientOptions["token"];
  readonly #fetch: HttpFetch;
  readonly #clock: Clock;
  readonly #base: URL;
  readonly #writes: boolean;
  /** Asking again while limited can get the owner's account blocked, so we do not. */
  #limitedUntil = 0;
  /** GraphQL has an hourly limit of its own: REST goes on when it is used up. */
  #queriesLimitedUntil = 0;

  constructor(opts: GitHubClientOptions) {
    this.#token = opts.token;
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#clock = opts.clock ?? systemClock;
    this.#base = parseBase(opts.baseUrl ?? GITHUB_API);
    this.#writes = opts.writes ?? false;
  }

  async get<T>(endpoint: Endpoint<T>, opts: FetchOptions): Promise<Fetched<T>> {
    this.#ready(opts.signal);
    const url =
      opts.page === undefined
        ? this.#url(endpoint.path, endpoint.query)
        : this.#sameOrigin(opts.page);
    const headers = {
      ...(await this.#headers()),
      ...(opts.etag === undefined ? {} : { "if-none-match": opts.etag }),
    };
    const res = await this.#send(url, headers, opts.signal);
    if (res.status === 304) {
      await discard(res);
      return { changed: false };
    }
    if (res.status !== 200) throw await this.#failure(res, endpoint.path, opts.signal);
    return {
      changed: true,
      data: parseBody(endpoint, await readText(res, MAX_BODY_BYTES, opts.signal)),
      etag: res.headers.get("etag"),
      next: this.#nextPage(res.headers.get("link")),
    };
  }

  /**
   * Asks GraphQL. GitHub reports errors inside a 200 answer, and any error
   * fails the query: half an answer would look like fewer things. A used up
   * GraphQL limit is an "error", not "rate_limited", which would also stop
   * everything read by REST.
   */
  async query<T>(query: Query<T>, opts: { signal: AbortSignal }): Promise<T> {
    // GraphQL takes changes at the same address, so the document itself must be a query.
    if (!/^query\b/.test(query.document) || /\b(?:mutation|subscription)\b/.test(query.document)) {
      throw new GitHubFailure("error", "refused to send GitHub a query that is not one");
    }
    this.#ready(opts.signal);
    if (this.#queriesLimitedUntil > this.#clock.now()) throw queriesLimited(query);
    const headers = { ...(await this.#headers()), "content-type": "application/json" };
    let res: Response;
    try {
      res = await this.#fetch(this.#queryUrl().href, {
        method: "POST",
        headers,
        body: JSON.stringify({ query: query.document, variables: query.variables }),
        signal: opts.signal,
        redirect: "manual",
      });
    } catch (err) {
      throw networkFailure(err, opts.signal);
    }
    const usedUp =
      res.headers.get("x-ratelimit-remaining") === "0" && res.headers.get("retry-after") === null;
    if (res.status !== 200) {
      if (!usedUp || (res.status !== 403 && res.status !== 429)) {
        throw await this.#failure(res, query.label, opts.signal);
      }
      await discard(res);
      throw this.#stopQueries(query, res);
    }
    const json = parseJson(query.label, await readText(res, MAX_BODY_BYTES, opts.signal, 200));
    const errors = (json as { errors?: unknown } | null)?.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const all = errors.map((e) => (e ?? {}) as { type?: unknown; message?: unknown });
      const says = all.map((e) => (typeof e.message === "string" ? e.message : "")).join("\n");
      // The limits against bursts are shared with REST.
      if (res.headers.get("retry-after") !== null || /secondary rate limit/i.test(says)) {
        const retryAfterMs = this.#retryAfter(res, says) ?? DEFAULT_RETRY_MS;
        this.#limitedUntil = this.#clock.now() + retryAfterMs;
        throw new GitHubFailure("rate_limited", "GitHub rate limit reached", {
          httpStatus: 200,
          retryAfterMs,
        });
      }
      const types = all.map((e) => String(e.type)).filter((t) => /^[A-Z_]{1,40}$/.test(t));
      if (usedUp || types.some((t) => t.startsWith("RATE_LIMIT"))) {
        throw this.#stopQueries(query, res);
      }
      const why = types[0] === undefined ? "" : ` (${types[0]})`;
      throw new GitHubFailure("error", `GitHub refused to tell ${query.label}${why}`, {
        httpStatus: 200,
      });
    }
    return parseShape(query.label, query.schema, (json as { data?: unknown } | null)?.data);
  }

  #stopQueries(query: Query<unknown>, res: Response): GitHubFailure {
    this.#queriesLimitedUntil = this.#clock.now() + (this.#retryAfter(res, "") ?? DEFAULT_RETRY_MS);
    return queriesLimited(query);
  }

  /**
   * Sends one write, once: never again after a failure and never to another
   * address. Null when GitHub did it but its answer cannot be read. Only
   * `Connector.act` may call this, with what the owner approved.
   */
  async post<T>(write: Write<T>, opts: { signal: AbortSignal }): Promise<T | null> {
    if (!this.#writes) {
      throw new GitHubFailure("error", "writing to GitHub is turned off for this connector");
    }
    this.#ready(opts.signal);
    const headers = { ...(await this.#headers()), "content-type": "application/json" };
    const body = JSON.stringify(write.body);
    let res: Response;
    try {
      res = await this.#fetch(this.#url(write.path).href, {
        method: "POST",
        headers,
        body,
        signal: opts.signal,
        redirect: "manual",
      });
    } catch (err) {
      const failure = networkFailure(err, opts.signal);
      throw failure instanceof GitHubFailure ? unsure(failure.message) : failure;
    }
    if (res.status === write.created) {
      // It is done, so nothing after this may look like a failure.
      const text = await readText(res, MAX_BODY_BYTES, opts.signal).catch(() => "");
      return parseCreated(write, text);
    }
    if (res.status >= 300 && res.status < 400) {
      await discard(res);
      throw new GitHubFailure(
        "error",
        `nothing was sent: ${write.path} has moved. Put the repository's new name in the config`,
        { httpStatus: res.status },
      );
    }
    if (res.status === 422) {
      await discard(res);
      const why = write.refused === undefined ? "" : `: ${write.refused}`;
      throw new GitHubFailure(
        "error",
        `GitHub did not accept the content for ${write.path}${why}`,
        { httpStatus: res.status },
      );
    }
    const failure = await this.#failure(res, write.path, opts.signal, "write to");
    throw res.status >= 500 || res.status < 300 ? unsure(failure.message, res.status) : failure;
  }

  #ready(signal: AbortSignal): void {
    signal.throwIfAborted();
    const wait = this.#limitedUntil - this.#clock.now();
    if (wait > 0) {
      throw new GitHubFailure("rate_limited", "GitHub rate limit reached", { retryAfterMs: wait });
    }
  }

  async #headers(): Promise<Record<string, string>> {
    return {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${await this.#readToken()}`,
      "user-agent": "DeskOS",
      "x-github-api-version": GITHUB_API_VERSION,
    };
  }

  /** Follows redirects itself: a renamed repository answers with one, and the token must stay here. */
  async #send(start: URL, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let res: Response;
      try {
        res = await this.#fetch(url.href, { method: "GET", headers, signal, redirect: "manual" });
      } catch (err) {
        throw networkFailure(err, signal);
      }
      if (![301, 302, 307, 308].includes(res.status)) return res;
      await discard(res);
      const location = res.headers.get("location");
      if (location === null) break;
      url = this.#sameOrigin(location, url);
    }
    throw new GitHubFailure("error", "GitHub sent a redirect that leads nowhere");
  }

  async #readToken(): Promise<string> {
    const token = (await this.#token())?.trim();
    if (!token) throw new GitHubFailure("unauthorized", "no GitHub token is set");
    // Checked here because fetch would quote the whole header in its error.
    if (!/^[\x21-\x7e]+$/.test(token)) {
      throw new GitHubFailure("unauthorized", "the GitHub token has characters no token can have");
    }
    return token;
  }

  #url(path: string, query: Readonly<Record<string, string>> = {}): URL {
    // GitHub Enterprise Server keeps its API under a path, so append instead of resolving.
    const url = new URL(this.#base.href.replace(/\/$/, "") + path);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return url;
  }

  /** GitHub Enterprise Server has REST at `/api/v3` and GraphQL at `/api/graphql`. */
  #queryUrl(): URL {
    const url = this.#url("/graphql");
    url.pathname = url.pathname.replace(/\/v3\/graphql$/, "/graphql");
    return url;
  }

  #sameOrigin(href: string, relativeTo: URL = this.#base): URL {
    const url = URL.canParse(href, relativeTo.href) ? new URL(href, relativeTo) : null;
    if (url?.origin !== this.#base.origin || url.username !== "" || url.password !== "") {
      throw new GitHubFailure("error", "refused to follow a link away from the GitHub API");
    }
    return url;
  }

  #nextPage(link: string | null): string | null {
    if (link === null) return null;
    for (const match of link.matchAll(/<([^<>]*)>([^<]*)/g)) {
      if (/;\s*rel="?next"?\s*(?:[;,]|$)/.test(match[2] ?? "")) {
        return this.#sameOrigin(match[1] ?? "").href;
      }
    }
    return null;
  }

  async #failure(
    res: Response,
    path: string,
    signal: AbortSignal,
    verb: "read" | "write to" = "read",
  ): Promise<GitHubFailure> {
    const httpStatus = res.status;
    if (httpStatus === 403 || httpStatus === 429) {
      const body = await readText(res, MAX_ERROR_BYTES, signal).catch(() => {
        signal.throwIfAborted();
        return "";
      });
      const retryAfterMs = this.#retryAfter(res, body);
      if (retryAfterMs !== null) {
        this.#limitedUntil = this.#clock.now() + retryAfterMs;
        return new GitHubFailure("rate_limited", "GitHub rate limit reached", {
          httpStatus,
          retryAfterMs,
        });
      }
      const needs = res.headers.get("x-accepted-github-permissions") ?? "";
      const known = /^[a-z_=,; ]{1,200}$/.test(needs) ? ` (needs ${needs})` : "";
      return new GitHubFailure("error", `the GitHub token may not ${verb} ${path}${known}`, {
        httpStatus,
      });
    }
    await discard(res);
    switch (httpStatus) {
      case 401:
        return new GitHubFailure("unauthorized", "GitHub refused the token: expired or revoked?", {
          httpStatus,
        });
      case 404:
        return new GitHubFailure("error", `${path} does not exist or the token cannot see it`, {
          httpStatus,
        });
      case 410:
        return new GitHubFailure(
          "error",
          `${path} is gone, or GitHub retired API version ${GITHUB_API_VERSION}`,
          { httpStatus },
        );
      default:
        return new GitHubFailure("error", `GitHub answered ${httpStatus} for ${path}`, {
          httpStatus,
        });
    }
  }

  /** Null when a 403 is about permissions, not limits. */
  #retryAfter(res: Response, body: string): number | null {
    const seconds = Number(res.headers.get("retry-after") ?? Number.NaN);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1000, Math.ceil(seconds * 1000));
    if (res.headers.get("x-ratelimit-remaining") === "0") {
      const reset = Number(res.headers.get("x-ratelimit-reset") ?? Number.NaN);
      if (!Number.isFinite(reset)) return DEFAULT_RETRY_MS;
      return Math.min(MAX_RESET_MS, Math.max(1000, reset * 1000 - this.#clock.now()));
    }
    if (res.status === 429 || /rate limit/i.test(body)) return DEFAULT_RETRY_MS;
    return null;
  }
}

function parseBase(value: string): URL {
  const url = new URL(value);
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("the GitHub API address must use https");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("the GitHub API address must be a plain address");
  }
  return url;
}

function parseBody<T>(endpoint: Endpoint<T>, text: string): T {
  return parseShape(endpoint.path, endpoint.schema, parseJson(endpoint.path, text));
}

function parseJson(what: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new GitHubFailure("error", `GitHub sent something other than JSON for ${what}`, {
      httpStatus: 200,
    });
  }
}

function parseShape<T>(what: string, schema: z.ZodType<T>, json: unknown): T {
  const parsed = schema.safeParse(json);
  if (parsed.success) return parsed.data;
  throw new GitHubFailure("error", `GitHub changed the shape of ${what}: ${where(parsed.error)}`, {
    httpStatus: 200,
  });
}

function queriesLimited(query: Query<unknown>): GitHubFailure {
  return new GitHubFailure(
    "error",
    `GitHub's hourly limit for queries is used up, so ${query.label} have to wait`,
    { httpStatus: 200 },
  );
}

function parseCreated<T>(write: Write<T>, text: string): T | null {
  try {
    return write.schema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

/** The request may have arrived before things went wrong. Sending it again could do it twice. */
function unsure(message: string, httpStatus?: number): GitHubFailure {
  return new GitHubFailure(
    "error",
    `${message}. It may have been done anyway: look on GitHub before trying again`,
    { uncertain: true, ...(httpStatus === undefined ? {} : { httpStatus }) },
  );
}

/** Field names only, never values. */
function where(error: z.ZodError): string {
  const paths = error.issues.map((i) => i.path.map(String).join(".") || "the whole answer");
  return [...new Set(paths)].slice(0, 3).join(", ");
}

/** With `httpStatus`, an answer that is too large says so with that status. */
async function readText(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
  httpStatus?: number,
): Promise<string> {
  if (!res.body) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for await (const chunk of res.body) {
      size += chunk.byteLength;
      // Leaving the loop cancels the rest of the download.
      if (size > maxBytes) {
        throw new GitHubFailure(
          "error",
          "GitHub sent a far too large answer",
          httpStatus === undefined ? {} : { httpStatus },
        );
      }
      text += decoder.decode(chunk, { stream: true });
    }
  } catch (err) {
    if (err instanceof GitHubFailure) throw err;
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
  return new GitHubFailure("error", `could not reach GitHub${code ? ` (${cause?.code})` : ""}`);
}
