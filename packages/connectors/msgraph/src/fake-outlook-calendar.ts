import type { HttpFetch } from "./client.ts";

type Json = Record<string, unknown>;
export interface FakeEvent extends Json {
  id: string;
  /** Epoch ms. */
  from: number;
  to: number;
}

const BASE = "https://graph.microsoft.com/v1.0/me";
const fail = (status: number, code: string) => Response.json({ error: { code } }, { status });
const time = (at: number) => ({
  dateTime: `${new Date(at).toISOString().slice(0, 19)}.0000000`,
  timeZone: "UTC",
});

/**
 * A scripted calendar behind the requests the connector makes: a list of
 * changes that says no more than an id, and a listing of a window. Test use only.
 */
export class FakeOutlookCalendar {
  calendar: Json = { id: "c1", name: "Calendar", owner: { address: "me@example.com" } };
  #events: FakeEvent[] = [];
  /** Deleted, but still found by their id. */
  readonly #trash = new Map<string, FakeEvent>();
  readonly #changes: string[] = [];
  pageSize = 50;
  /** Every request: `calendar`, `changes`, `list`, or an event's id. */
  readonly calls: { what: string; url: URL; prefer: string }[] = [];
  /** Answers instead of the data, by the same names. Undefined: answer as usual. */
  readonly refuse = new Map<string, (url: URL) => Response | undefined>();

  /** Adds an event, or replaces the one with its id. */
  put(event: FakeEvent): void {
    const at = this.#events.findIndex((e) => e.id === event.id);
    if (at === -1) this.#events.push(event);
    else this.#events[at] = event;
    this.#changes.push(event.id);
  }

  delete(id: string, opts: { trash?: boolean } = {}): void {
    const event = this.#events.find((e) => e.id === id);
    if (!event) throw new Error(`no event ${id}`);
    if (opts.trash) this.#trash.set(id, event);
    this.#events = this.#events.filter((e) => e !== event);
    this.#changes.push(id);
  }

  readonly fetch: HttpFetch = async (href, init) => {
    const url = new URL(href);
    if (!href.startsWith(`${BASE}/`)) return new Response("", { status: 500 });
    const path = url.pathname.split("/").slice(3).map(decodeURIComponent);
    const what =
      path[0] === "calendarView" ? (path[1] ? "changes" : "list") : (path.at(-1) as string);
    this.calls.push({ what, url, prefer: new Headers(init.headers).get("prefer") ?? "" });
    const refused = this.refuse.get(what)?.(url);
    if (refused) return refused;
    if (what === "calendar") return Response.json(this.calendar);
    if (what === "changes") return Response.json(this.#delta(url.searchParams));
    if (what === "list") return Response.json(this.#list(url.searchParams));
    const event = this.#events.find((e) => e.id === what) ?? this.#trash.get(what);
    return event ? Response.json(toGraph(event)) : fail(404, "ErrorItemNotFound");
  };

  #delta(q: URLSearchParams): Json {
    const since = q.get("$deltatoken");
    const all = since === null ? this.#events.map((e) => e.id) : this.#changes.slice(Number(since));
    return {
      value: all.map((id) => ({ id })),
      "@odata.deltaLink": `${BASE}/calendarView/delta?$deltatoken=${this.#changes.length}`,
    };
  }

  #list(q: URLSearchParams): Json {
    const from = Date.parse(q.get("startDateTime") ?? "");
    const to = Date.parse(q.get("endDateTime") ?? "");
    const at = Number(q.get("$skip") ?? 0);
    const all = this.#events.filter((e) => e.from < to && e.to > from);
    const end = at + this.pageSize;
    const next = new URLSearchParams(q);
    next.set("$skip", String(end));
    return {
      value: all.slice(at, end).map(toGraph),
      ...(end < all.length ? { "@odata.nextLink": `${BASE}/calendarView?${next}` } : {}),
    };
  }
}

const toGraph = ({ from, to, ...rest }: FakeEvent): Json => ({
  start: time(from),
  end: time(to),
  ...rest,
});
