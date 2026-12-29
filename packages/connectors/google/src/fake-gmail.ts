import type { HttpFetch } from "./client.ts";

type Json = Record<string, unknown>;
export interface FakeMessage extends Json {
  id: string;
  labelIds?: string[];
}
type Change = "messagesAdded" | "messagesDeleted" | "labelsAdded" | "labelsRemoved";

/**
 * A scripted mailbox behind the requests the connector makes, with
 * Google's paging and history. Test use only.
 */
export class FakeGmail {
  /** Newest first, as Google lists them. */
  #messages: FakeMessage[] = [];
  readonly #history: Json[] = [];
  #at = 1000;
  /** Changes on one page, unless the request asks for fewer. */
  changesPerPage = 100;
  /** History ids up to this one are too old. */
  forgotten = 0;
  /** Every request: its last path part and its query. */
  readonly calls: { what: string; query: Record<string, string> }[] = [];
  /** What was sent, word for word. */
  readonly posts: Json[] = [];
  /** Answers instead of the data, by last path part. Undefined: answer as usual. */
  readonly refuse = new Map<string, (query: URLSearchParams) => Response | undefined>();

  /** One record in the history, about any number of messages. */
  record(change: Change, ids: string[]): void {
    // Real ids have gaps.
    this.#at += 7;
    const list = ids.map((id) => ({ message: { id, threadId: id }, labelIds: ["X"] }));
    this.#history.push({ id: String(this.#at), messages: [], [change]: list });
  }

  add(message: FakeMessage): void {
    this.#messages.unshift({ threadId: `t-${message.id}`, labelIds: ["INBOX"], ...message });
    this.record("messagesAdded", [message.id]);
  }

  label(id: string, labelIds: string[]): void {
    this.#messages = this.#messages.map((m) => (m.id === id ? { ...m, labelIds } : m));
    this.record("labelsAdded", [id]);
  }

  /** Gone for good, without a trace in the history when `quietly`. */
  delete(id: string, opts: { quietly?: boolean } = {}): void {
    this.#messages = this.#messages.filter((m) => m.id !== id);
    if (!opts.quietly) this.record("messagesDeleted", [id]);
  }

  readonly fetch: HttpFetch = async (href, init) => {
    const url = new URL(href);
    const q = url.searchParams;
    const base = "https://gmail.googleapis.com/gmail/v1/users/me/";
    if (!href.startsWith(base)) return new Response("", { status: 500 });
    const what = url.pathname.split("/").at(-1) as string;
    this.calls.push({ what, query: Object.fromEntries(q) });
    const refused = this.refuse.get(what)?.(q);
    if (refused) return refused;
    if (init.method === "POST") {
      if (what !== "send") return new Response("", { status: 404 });
      this.posts.push(JSON.parse(String(init.body)) as Json);
      return Response.json({ id: `sent-${this.posts.length}`, labelIds: ["SENT"] });
    }
    if (what === "profile") {
      return Response.json({ emailAddress: "me@example.com", historyId: String(this.#at) });
    }
    if (what === "messages") {
      // Only the `after:<seconds>` the connector sends. Messages without a time always match.
      const after = Number(/^after:(\d+)$/.exec(q.get("q") ?? "")?.[1] ?? 0) * 1000;
      const listed = this.#messages.filter(
        (m) =>
          !m.labelIds?.some((l) => l === "TRASH" || l === "SPAM") &&
          (m.internalDate === undefined || Number(m.internalDate) > after),
      );
      const { items, more } = page(q, listed, Number(q.get("maxResults")));
      const messages = items.map((m) => ({ id: m.id, threadId: m.threadId }));
      return Response.json({ ...(messages.length > 0 ? { messages } : {}), ...more });
    }
    if (what === "history") {
      const start = Number(q.get("startHistoryId"));
      if (start <= this.forgotten) return Response.json({ error: {} }, { status: 404 });
      const since = this.#history.filter((r) => Number(r.id) > start);
      const size = Math.min(this.changesPerPage, Number(q.get("maxResults")));
      const { items, more } = page(q, since, size);
      const history = items.length > 0 ? { history: items } : {};
      return Response.json({ ...history, ...more, historyId: String(this.#at) });
    }
    const message = this.#messages.find((m) => m.id === what);
    return message ? Response.json(message) : Response.json({ error: {} }, { status: 404 });
  };
}

function page<T>(q: URLSearchParams, all: T[], size: number): { items: T[]; more: Json } {
  const from = Number(q.get("pageToken")?.replace("page-", "") ?? 0);
  const end = from + size;
  return {
    items: all.slice(from, end),
    more: end < all.length ? { nextPageToken: `page-${end}` } : {},
  };
}
