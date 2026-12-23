import { type Clock, KeyedLock, systemClock } from "@deskos/core";
import { type OAuthClient, OAuthFailure } from "./client.ts";
import { type TokenSet, tokenSetSchema } from "./tokens.ts";

/** Refresh this long before the access token ends, so it does not end mid-request. */
const MARGIN_MS = 2 * 60_000;

/** One sealed value: a single name in the workspace's `SecretStore`. */
export interface SecretSlot {
  get(): Promise<string | null>;
  set(value: string): Promise<void>;
  delete(): Promise<unknown>;
}

export interface OAuthSessionOptions {
  client: OAuthClient;
  /** What the connector needs now. A sign-in that allowed less counts as ended. */
  scopes: readonly string[];
  slot: SecretSlot;
  clock?: Clock;
}

/**
 * The stored sign-in of one connector. Hands out access tokens, refreshing
 * when needed. Reads and changes run one at a time, so many callers cause one
 * refresh, and a refresh cannot bring back a sign-in that was just removed.
 */
export class OAuthSession {
  readonly #client: OAuthClient;
  readonly #scopes: readonly string[];
  readonly #slot: SecretSlot;
  readonly #clock: Clock;
  readonly #lock = new KeyedLock();
  /** A refresh token the service refused. Asking again cannot help. */
  #ended: string | null = null;

  constructor(opts: OAuthSessionOptions) {
    this.#client = opts.client;
    this.#scopes = opts.scopes;
    this.#slot = opts.slot;
    this.#clock = opts.clock ?? systemClock;
  }

  /**
   * An access token, or null when nobody signed in. Pass the token the service
   * just answered 401 to as `refused` to get another one before its time.
   */
  token(opts: { refused?: string } = {}): Promise<string | null> {
    return this.#serial(async () => {
      const tokens = await this.#read();
      if (tokens === null) return null;
      const { access_token, expires_at } = tokens;
      const refused = opts.refused === access_token;
      const now = this.#clock.now();
      if (!refused && (expires_at === null || now < expires_at - MARGIN_MS)) return access_token;
      try {
        return await this.#refresh(tokens);
      } catch (err) {
        // Within the margin the old one still works, so a short outage is no failure.
        const outage = err instanceof OAuthFailure && err.status !== "unauthorized";
        const usable = !refused && expires_at !== null && this.#clock.now() < expires_at;
        if (outage && usable) return access_token;
        throw err;
      }
    });
  }

  /** Stores a new sign-in in place of any earlier one. */
  save(tokens: TokenSet): Promise<void> {
    return this.#serial(() => this.#slot.set(JSON.stringify(tokens)));
  }

  /**
   * Forgets the sign-in here, then ends it at the service when asked to. The
   * stored tokens are gone even when the second part fails, which rejects.
   * True when the service was told.
   */
  signOut(opts: { revoke: boolean }): Promise<boolean> {
    return this.#serial(async () => {
      let tokens: TokenSet | null = null;
      if (opts.revoke) {
        // One that cannot be read, or belongs to another client, is only deleted.
        // One that allows less than the connector needs now is still ended there.
        tokens = await this.#stored().catch(() => null);
      }
      await this.#slot.delete();
      if (tokens === null || this.#client.provider.revokeUrl === null) return false;
      await this.#client.revoke(tokens);
      return true;
    });
  }

  async #refresh(tokens: TokenSet): Promise<string> {
    const { name } = this.#client.provider;
    if (tokens.refresh_token !== null && tokens.refresh_token === this.#ended) {
      throw new OAuthFailure("unauthorized", `the ${name} sign-in has ended: sign in again`, {
        code: "invalid_grant",
      });
    }
    let next: TokenSet;
    try {
      next = await this.#client.refresh(tokens);
    } catch (err) {
      if (err instanceof OAuthFailure && err.code === "invalid_grant") {
        this.#ended = tokens.refresh_token;
      }
      throw err;
    }
    // Saved before use: the old refresh token may be dead already.
    await this.#slot.set(JSON.stringify(next));
    this.#requireScopes(next);
    return next.access_token;
  }

  async #read(): Promise<TokenSet | null> {
    const tokens = await this.#stored();
    if (tokens !== null) this.#requireScopes(tokens);
    return tokens;
  }

  /** The stored sign-in of this client, whatever it allows. */
  async #stored(): Promise<TokenSet | null> {
    const text = await this.#slot.get();
    if (text === null) return null;
    const { name, id } = this.#client.provider;
    const parsed = tokenSetSchema.safeParse(parseJson(text));
    if (!parsed.success) {
      throw new OAuthFailure("unauthorized", `the stored ${name} sign-in is unreadable`);
    }
    const tokens = parsed.data;
    if (tokens.provider !== id || tokens.client_id !== this.#client.clientId) {
      throw new OAuthFailure(
        "unauthorized",
        `the stored sign-in is for another ${name} client id: sign in again`,
      );
    }
    return tokens;
  }

  #requireScopes(tokens: TokenSet): void {
    if (this.#scopes.every((s) => tokens.scopes.includes(s))) return;
    throw new OAuthFailure(
      "unauthorized",
      `the ${this.#client.provider.name} sign-in does not allow what this connector needs: sign in again`,
    );
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    return this.#lock.run("session", fn);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
