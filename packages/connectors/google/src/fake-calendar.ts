import type { HttpFetch } from "./client.ts";

type Json = Record<string, unknown>;
interface FakeEvent extends Json {
  id: string;
}

/**
 * Scripted calendars behind the two listings the connector reads, with
 * Google's paging, time window, and sync tokens. Test use only.
 */
export class FakeCalendar {
  calendars: Json[] = [{ id: "me@example.com", summary: "Me", primary: true, accessRole: "owner" }];
  pageSize = 100;
  /** Every request, as the calendar's id (or "list") and its query. */
  readonly calls: { calendar: string; query: Record<string, string> }[] = [];
  /** Answers instead of the data, by calendar id or "list". Undefined: answer as usual. */
  readonly refuse = new Map<string, (query: URLSearchParams) => Response | undefined>();
  /** Changes in order, by calendar. A sync token is a position in here. */
  readonly #log = new Map<string, FakeEvent[]>();
  /** Goes in front of every sync token. */
  tokenPrefix = "sync-";

  /** Adds or changes an event. */
  put(calendar: string, event: FakeEvent): void {
    const log = this.#log.get(calendar) ?? [];
    log.push(event);
    this.#log.set(calendar, log);
  }

  readonly fetch: HttpFetch = async (href) => {
    const url = new URL(href);
    const q = url.searchParams;
    const match = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(url.pathname);
    const calendar = match ? decodeURIComponent(match[1] as string) : "list";
    if (url.pathname.endsWith("/primary")) return Response.json({ id: "me@example.com" });
    this.calls.push({ calendar, query: Object.fromEntries(q) });
    const refused = this.refuse.get(calendar)?.(q);
    if (refused) return refused;
    if (!match) return Response.json(this.#page(q, this.calendars, {}));
    const log = this.#log.get(calendar) ?? [];
    const token = q.get("syncToken");
    if (token !== null && (q.has("timeMin") || q.has("timeMax"))) {
      return new Response("{}", { status: 400 });
    }
    const changed = token === null ? log : log.slice(Number(token.replace(this.tokenPrefix, "")));
    const latest = [...new Map(changed.map((e) => [e.id, e])).values()];
    return Response.json(
      this.#page(q, latest, { nextSyncToken: `${this.tokenPrefix}${log.length}` }),
    );
  };

  #page(q: URLSearchParams, all: Json[], last: Json): Json {
    const size = Math.min(this.pageSize, Number(q.get("maxResults")));
    const from = Number(q.get("pageToken")?.replace("page-", "") ?? 0);
    const items = all.slice(from, from + size);
    const end = from + size;
    return { items, ...(end < all.length ? { nextPageToken: `page-${end}` } : last) };
  }
}
