import { type Clock, ConnectorFailure, systemClock } from "@deskos/core";
import { z } from "zod";
import type { OAuthProvider } from "./providers.ts";
import { type TokenSet, tokenText } from "./tokens.ts";

export const MAX_CLIENT_ID = 500;
const REQUEST_MS = 30_000;
const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_RETRY_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;

export type OAuthFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Unknown fields are dropped, as the standard asks. */
const answerSchema = z.object({
  access_token: tokenText,
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.number().positive().optional(),
  refresh_token: tokenText.optional(),
  scope: z.string().optional(),
});

/** A failed sign-in, refresh, or revoke. Messages never quote the service's own text or a token. */
export class OAuthFailure extends ConnectorFailure {
  /** The standard error code (`invalid_grant`, `access_denied`), when there was a readable one. */
  readonly code: string | null;

  constructor(
    status: "unauthorized" | "rate_limited" | "error",
    message: string,
    opts: { code?: string | null; retryAfterMs?: number } = {},
  ) {
    super(
      status,
      message,
      opts.retryAfterMs === undefined ? {} : { retryAfterMs: opts.retryAfterMs },
    );
    this.name = "OAuthFailure";
    this.code = opts.code ?? null;
  }
}

/** An error code from the service, or null when it is not one: it is untrusted text. */
export function readCode(value: unknown): string | null {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null;
}

export interface OAuthClientOptions {
  provider: OAuthProvider;
  clientId: string;
  /** Asked on every use. Null when the client has none. */
  clientSecret?: () => Promise<string | null>;
  fetch?: OAuthFetch;
  clock?: Clock;
}

/**
 * Talks to a service's token endpoint for one registered client. Codes and
 * tokens go in a POST body to the provider's own https addresses only, and
 * redirects are refused. Never retries.
 */
export class OAuthClient {
  readonly provider: OAuthProvider;
  readonly clientId: string;
  readonly #secret: () => Promise<string | null>;
  readonly #fetch: OAuthFetch;
  readonly #clock: Clock;

  constructor(opts: OAuthClientOptions) {
    const { provider, clientId } = opts;
    if (clientId.length > MAX_CLIENT_ID || !/^[!-~]+$/.test(clientId)) {
      throw new Error(`that is not a ${provider.name} client id`);
    }
    for (const url of [provider.authorizeUrl, provider.tokenUrl, provider.revokeUrl]) {
      if (url !== null) requireSafe(url);
    }
    this.provider = provider;
    this.clientId = clientId;
    this.#secret = opts.clientSecret ?? (async () => null);
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#clock = opts.clock ?? systemClock;
  }

  /** The page the owner signs in on. */
  authorizeUrl(opts: {
    redirectUri: string;
    scopes: readonly string[];
    state: string;
    challenge: string;
  }): string {
    const url = new URL(this.provider.authorizeUrl);
    const params = {
      ...this.provider.authorizeParams,
      client_id: this.clientId,
      redirect_uri: opts.redirectUri,
      response_type: "code",
      scope: opts.scopes.join(" "),
      state: opts.state,
      code_challenge: opts.challenge,
      code_challenge_method: "S256",
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.href;
  }

  /** Trades the code from the redirect for tokens. */
  async exchange(
    grant: { code: string; verifier: string; redirectUri: string; scopes: readonly string[] },
    signal?: AbortSignal,
  ): Promise<TokenSet> {
    return this.#grant(
      {
        grant_type: "authorization_code",
        code: grant.code,
        code_verifier: grant.verifier,
        redirect_uri: grant.redirectUri,
      },
      { scopes: grant.scopes, refresh_token: null },
      signal,
    );
  }

  /**
   * A new access token. Takes no signal on purpose: some services replace the
   * refresh token here, and an answer nobody reads would lose the sign-in.
   */
  async refresh(tokens: TokenSet): Promise<TokenSet> {
    if (tokens.refresh_token === null) {
      throw new OAuthFailure("unauthorized", `the ${this.provider.name} sign-in has ended`);
    }
    return this.#grant(
      {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        ...(this.provider.scopesOnRefresh ? { scope: tokens.scopes.join(" ") } : {}),
      },
      tokens,
    );
  }

  /** Ends the sign-in at the service. A token it no longer knows counts as done. */
  async revoke(tokens: TokenSet): Promise<void> {
    if (this.provider.revokeUrl === null) return;
    const token = tokens.refresh_token ?? tokens.access_token;
    const { status, body, retryAfter } = await this.#post(this.provider.revokeUrl, { token });
    if (status === 200 || readCode(body?.error) === "invalid_token") return;
    throw this.#failure(status, body, retryAfter);
  }

  async #grant(
    fields: Record<string, string>,
    /** Kept when the answer leaves them out, which means "unchanged". */
    before: { scopes: readonly string[]; refresh_token: string | null },
    signal?: AbortSignal,
  ): Promise<TokenSet> {
    const { noSecret, readScopes } = this.provider;
    const secret = noSecret === undefined ? await this.#secret() : null;
    const { status, body, retryAfter } = await this.#post(
      this.provider.tokenUrl,
      {
        ...fields,
        client_id: this.clientId,
        ...(secret === null ? {} : { client_secret: secret }),
      },
      signal,
    );
    if (status !== 200) {
      // Some services want a secret even from desktop apps, and only say so like this.
      if (
        secret === null &&
        noSecret === undefined &&
        readCode(body?.error) === "invalid_request"
      ) {
        throw new OAuthFailure(
          "error",
          `${this.provider.name} refused the request: this client id may need its client secret`,
          { code: "invalid_request" },
        );
      }
      throw this.#failure(status, body, retryAfter);
    }
    const parsed = answerSchema.safeParse(body);
    if (!parsed.success) {
      const names = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "all of it"))];
      throw new OAuthFailure(
        "error",
        `${this.provider.name} sent a token answer DeskOS cannot read: ${names.join(", ")}`,
      );
    }
    const { access_token, expires_in, scope } = parsed.data;
    const refresh_token = parsed.data.refresh_token ?? before.refresh_token;
    const asked = before.scopes;
    const granted = scope === undefined ? [...asked] : scope.split(" ").filter((s) => s !== "");
    return {
      version: 1,
      provider: this.provider.id,
      client_id: this.clientId,
      access_token,
      expires_at:
        expires_in === undefined ? null : this.#clock.now() + Math.floor(expires_in * 1000),
      refresh_token,
      scopes: readScopes?.({ granted, asked, lasting: refresh_token !== null }) ?? granted,
    };
  }

  async #post(
    url: string,
    fields: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: Record<string, unknown> | null; retryAfter: string | null }> {
    signal?.throwIfAborted();
    const timeout = new AbortController();
    const timer = this.#clock.setTimeout(() => timeout.abort(), REQUEST_MS);
    try {
      const res = await this.#fetch(url, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": "DeskOS",
        },
        body: new URLSearchParams(fields).toString(),
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
      });
      return {
        status: res.status,
        body: parseObject(await readText(res)),
        retryAfter: res.headers.get("retry-after"),
      };
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      const { name } = this.provider;
      if (timeout.signal.aborted) throw new OAuthFailure("error", `${name} did not answer in time`);
      // Only the system's error code: the rest could carry request details.
      const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : null;
      const code = typeof cause?.code === "string" && /^[A-Z_]{1,40}$/.test(cause.code);
      throw new OAuthFailure("error", `could not reach ${name}${code ? ` (${cause?.code})` : ""}`);
    } finally {
      timer.cancel();
    }
  }

  #failure(
    status: number,
    body: Record<string, unknown> | null,
    retryAfter: string | null,
  ): OAuthFailure {
    const { name } = this.provider;
    const code = readCode(body?.error);
    if (status === 429) {
      const seconds = Number(retryAfter ?? Number.NaN);
      const wait = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_RETRY_MS;
      return new OAuthFailure("rate_limited", `${name} asks to wait before signing in`, {
        code,
        retryAfterMs: Math.min(MAX_RETRY_MS, Math.ceil(wait)),
      });
    }
    switch (code) {
      case "invalid_grant":
        return new OAuthFailure("unauthorized", `the ${name} sign-in has ended: sign in again`, {
          code,
        });
      case "invalid_client":
      case "unauthorized_client":
      case "deleted_client":
        return new OAuthFailure(
          "unauthorized",
          `${name} refused the client id${this.provider.noSecret === undefined ? " or its secret" : `: ${this.provider.noSecret}`}`,
          { code },
        );
      case "consent_required":
      case "interaction_required":
        return new OAuthFailure("unauthorized", `${name} wants you to sign in again`, { code });
      case "admin_policy_enforced":
        return new OAuthFailure("unauthorized", blockedByAdmin(name), { code });
      default:
        return new OAuthFailure(
          "error",
          `${name} answered ${status}${code === null ? "" : ` (${code})`} to a sign-in request`,
          { code },
        );
    }
  }
}

export function blockedByAdmin(name: string): string {
  return `the administrator of this ${name} account does not allow DeskOS`;
}

/** https, or http on this machine (tests). */
function requireSafe(value: string): void {
  const url = new URL(value);
  const local = ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("sign-in addresses must use https");
  }
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const json: unknown = JSON.parse(text);
    return typeof json === "object" && json !== null ? (json as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Empty when far too large: no real answer comes close. */
async function readText(res: Response): Promise<string> {
  if (!res.body) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return "";
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
