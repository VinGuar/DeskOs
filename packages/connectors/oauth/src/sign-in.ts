import { type Clock, systemClock } from "@deskos/core";
import { listenForCallback } from "./callback.ts";
import { blockedByAdmin, type OAuthClient, OAuthFailure, readCode } from "./client.ts";
import { challengeFor, randomToken } from "./pkce.ts";
import type { TokenSet } from "./tokens.ts";

export const DEFAULT_SIGN_IN_MS = 5 * 60_000;

export interface SignInOptions {
  client: OAuthClient;
  /** All of them are needed: a sign-in that allows fewer fails. */
  scopes: readonly string[];
  /** Shows the owner the sign-in page. */
  open: (url: string) => void | Promise<void>;
  signal?: AbortSignal;
  timeoutMs?: number;
  clock?: Clock;
}

/**
 * One sign-in in the owner's browser: authorization code with PKCE and a
 * redirect to this machine. Returns the tokens and stores nothing, so a
 * sign-in that fails leaves an earlier one as it was.
 */
export async function signIn(opts: SignInOptions): Promise<TokenSet> {
  const { client, scopes, signal, clock = systemClock } = opts;
  if (scopes.length === 0) throw new Error("a sign-in needs at least one scope");
  signal?.throwIfAborted();
  const { name } = client.provider;
  const state = randomToken();
  const verifier = randomToken();
  const listener = await listenForCallback(state, clock, client.provider.redirectHost);
  const stop = giveUp(name, opts);
  try {
    const { redirectUri } = listener;
    const url = client.authorizeUrl({
      redirectUri,
      scopes,
      state,
      challenge: challengeFor(verifier),
    });
    // Opening may take until the browser closes, so its end is not waited for, only its failure.
    const opened = (async () => opts.open(url))().then(() => listener.result);
    const answer = await Promise.race([opened, listener.result, stop.promise]);
    if ("error" in answer) throw declined(name, readCode(answer.error));
    const tokens = await client.exchange(
      { code: answer.code, verifier, redirectUri, scopes },
      signal,
    );
    // Services let people untick single permissions on the sign-in page.
    const missing = scopes.filter((s) => !tokens.scopes.includes(s));
    if (missing.length > 0) {
      throw new OAuthFailure(
        "unauthorized",
        `the ${name} sign-in did not allow everything this connector needs (missing: ${missing.join(", ")})`,
      );
    }
    return tokens;
  } finally {
    stop.cancel();
    await listener.close();
  }
}

function declined(name: string, code: string | null): OAuthFailure {
  if (code === "access_denied") {
    return new OAuthFailure("unauthorized", `the ${name} sign-in was declined`, { code });
  }
  if (code === "admin_policy_enforced") {
    return new OAuthFailure("unauthorized", blockedByAdmin(name), { code });
  }
  const why = code === null ? "" : ` (${code})`;
  return new OAuthFailure("error", `${name} did not allow the sign-in${why}`, { code });
}

/** Rejects on abort or when the time is up. */
function giveUp(name: string, opts: SignInOptions): { promise: Promise<never>; cancel(): void } {
  const { signal, timeoutMs = DEFAULT_SIGN_IN_MS, clock = systemClock } = opts;
  let cancel = () => {};
  const promise = new Promise<never>((_, reject) => {
    const onAbort = () => reject(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = clock.setTimeout(
      () => reject(new OAuthFailure("error", `the ${name} sign-in was not finished in time`)),
      timeoutMs,
    );
    cancel = () => {
      timer.cancel();
      signal?.removeEventListener("abort", onAbort);
    };
  });
  // It may reject while nobody races it, during the code exchange.
  promise.catch(() => {});
  return { promise, cancel };
}
