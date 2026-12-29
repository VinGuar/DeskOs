/** How a service can fail, as the connector contract tries each one. */
export type Fault =
  /** The token is refused. */
  | "unauthorized"
  /** Too many requests, come back in 7 seconds. */
  | "rate_limited"
  /** The service is down for a moment. */
  | "server"
  /** An answer that is not what the API sends: a captive portal's page, say. */
  | "garbage"
  /** No answer at all. */
  | "network"
  /** An answer that never comes, until the request is called off. */
  | "hang";

/** A service's own way of saying it, where it differs from plain HTTP. */
export type FaultAnswers = Partial<Record<"unauthorized" | "rate_limited", () => Response>>;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Wraps a scripted service's fetch so that every request fails in one way
 * until told otherwise. Test use only.
 */
export class FaultyFetch {
  #fault: Fault | null = null;
  readonly #inner: Fetch;
  readonly #answers: FaultAnswers;

  constructor(inner: Fetch, answers: FaultAnswers = {}) {
    this.#inner = inner;
    this.#answers = answers;
  }

  /** From now on every request fails this way. Null: the service answers again. */
  fail(fault: Fault | null): void {
    this.#fault = fault;
  }

  readonly fetch: Fetch = async (url, init) => {
    switch (this.#fault) {
      case null:
        return this.#inner(url, init);
      case "unauthorized":
        return this.#answers.unauthorized?.() ?? Response.json({}, { status: 401 });
      case "rate_limited":
        return (
          this.#answers.rate_limited?.() ??
          Response.json({}, { status: 429, headers: { "retry-after": "7" } })
        );
      case "server":
        return new Response("Service Unavailable", { status: 503 });
      case "garbage":
        return new Response("<html><body>Sign in to the network</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      case "network":
        throw new TypeError("fetch failed");
      case "hang":
        return new Promise((_, reject) => {
          const { signal } = init;
          if (!signal) return;
          const stop = () => reject(signal.reason ?? new DOMException("aborted", "AbortError"));
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        });
    }
  };
}
