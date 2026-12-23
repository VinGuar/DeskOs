import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { type Clock, ConnectorFailure, errorCode, systemClock } from "@deskos/core";
import { isPublicAddress } from "./addresses.ts";
import type { CalendarSource } from "./connector.ts";
import { MAX_BYTES, TOO_LARGE } from "./limits.ts";

const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const DEFAULT_RETRY_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface CalendarFeedOptions {
  /** The feed's address, null when none is stored. Often a secret: whoever has it can read the calendar. */
  address: () => Promise<string | null>;
  fetch?: HttpFetch;
  /** The IP addresses of a host name. */
  resolve?: (host: string) => Promise<string[]>;
  clock?: Clock;
}

const failed = (message: string): ConnectorFailure => new ConnectorFailure("error", message);

/**
 * A calendar published at a web address. Messages never hold the address, any
 * part of it, or what the server said.
 *
 * Only https, and only servers on the internet, also after a redirect. The
 * check of the IP address comes before the connection, so a name could change
 * in between; the server would still have to prove with its certificate that
 * the name is its own before anything is asked of it.
 */
export class CalendarFeed implements CalendarSource {
  readonly #address: CalendarFeedOptions["address"];
  readonly #fetch: HttpFetch;
  readonly #resolve: (host: string) => Promise<string[]>;
  readonly #clock: Clock;
  #limitedUntil = 0;

  constructor(opts: CalendarFeedOptions) {
    this.#address = opts.address;
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#resolve =
      opts.resolve ?? (async (host) => (await lookup(host, { all: true })).map((a) => a.address));
    this.#clock = opts.clock ?? systemClock;
  }

  async read(signal: AbortSignal): Promise<Uint8Array> {
    signal.throwIfAborted();
    const wait = this.#limitedUntil - this.#clock.now();
    if (wait > 0) throw limited(wait);
    const address = await this.#address();
    if (address === null) {
      throw new ConnectorFailure("unauthorized", "no calendar address is stored");
    }
    let url = feedUrl(address);
    for (let hops = 0; ; hops++) {
      await this.#check(url, signal);
      const res = await this.#send(url, signal);
      if (res.status === 200) return await readBody(res, signal);
      await res.body?.cancel().catch(() => {});
      if (!REDIRECTS.has(res.status)) throw this.#failure(res);
      if (hops >= MAX_REDIRECTS) throw failed("the calendar's server redirects too often");
      url = redirectUrl(res.headers.get("location"), url);
    }
  }

  async #check(url: URL, signal: AbortSignal): Promise<void> {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    let addresses = [host];
    if (isIP(host) === 0) {
      try {
        addresses = await this.#resolve(host);
      } catch (err) {
        throw unreachable(errorCode(err));
      }
      signal.throwIfAborted();
      if (addresses.length === 0) throw unreachable("");
    }
    if (!addresses.every(isPublicAddress)) {
      throw failed("the calendar address leads to this machine or a private network");
    }
  }

  async #send(url: URL, signal: AbortSignal): Promise<Response> {
    try {
      return await this.#fetch(url.href, {
        method: "GET",
        headers: { accept: "text/calendar, */*;q=0.1", "user-agent": "DeskOS" },
        redirect: "manual",
        signal,
      });
    } catch (err) {
      throw networkFailure(err, signal);
    }
  }

  #failure(res: Response): ConnectorFailure {
    const { status } = res;
    if (status === 429) {
      const seconds = Number(res.headers.get("retry-after") ?? Number.NaN);
      const asked = seconds > 0 ? seconds * 1000 : DEFAULT_RETRY_MS;
      const wait = Math.min(MAX_RETRY_MS, Math.ceil(asked));
      this.#limitedUntil = this.#clock.now() + wait;
      return limited(wait);
    }
    if (status === 401) {
      return new ConnectorFailure(
        "unauthorized",
        "the calendar's server wants a sign-in: use the calendar's secret address",
      );
    }
    const gone = status === 403 || status === 404 || status === 410;
    const hint = gone ? ": the address may have been replaced by a new one" : "";
    return failed(`the calendar's server answered ${status}${hint}`);
  }
}

/** Reads what the owner pasted. `webcal:` is the usual way to write "subscribe to this". */
export function feedUrl(address: string): URL {
  const text = address.trim().replace(/^webcals?:/i, "https:");
  const url = URL.canParse(text) ? new URL(text) : null;
  if (url?.protocol !== "https:") {
    throw failed("the calendar address must start with https:// or webcal://");
  }
  if (url.username !== "" || url.password !== "") {
    throw failed("the calendar address must not hold a user name or password");
  }
  return url;
}

function redirectUrl(location: string | null, from: URL): URL {
  if (location === null || !URL.canParse(location, from.href)) {
    throw failed("the calendar's server redirects to nowhere");
  }
  const url = new URL(location, from.href);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw failed("the calendar's server redirects to an address DeskOS does not open");
  }
  return url;
}

async function readBody(res: Response, signal: AbortSignal): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      // Leaving the loop cancels the rest of the download.
      if (size > MAX_BYTES) throw failed(TOO_LARGE);
      chunks.push(chunk);
    }
  } catch (err) {
    if (ConnectorFailure.is(err)) throw err;
    throw networkFailure(err, signal);
  }
  return Buffer.concat(chunks);
}

const limited = (retryAfterMs: number): ConnectorFailure =>
  new ConnectorFailure("rate_limited", "the calendar's server asks to wait", { retryAfterMs });

/** Only the system's error code is kept: the message could hold the address. */
function networkFailure(err: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason;
  return unreachable(errorCode(err instanceof Error ? err.cause : undefined));
}

const unreachable = (code: string): ConnectorFailure =>
  failed(`could not reach the calendar's server${/^[A-Z_]{1,40}$/.test(code) ? ` (${code})` : ""}`);
