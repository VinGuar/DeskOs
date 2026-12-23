import type { HttpFetch } from "./client.ts";
import { SLACK_SCOPES } from "./endpoints.ts";

type Json = Record<string, unknown>;
export interface FakeMessage extends Json {
  ts: string;
  thread_ts?: string;
}

/**
 * A scripted workspace behind the five requests the connector makes, with
 * Slack's order and paging. Test use only.
 */
export class FakeSlack {
  readonly chats: Json[] = [];
  readonly people = new Map<string, Json>();
  readonly #messages = new Map<string, FakeMessage[]>();
  me = "U0ME";
  /** What the token may do, as Slack says it. Null: it does not say. */
  scopes: string | null = SLACK_SCOPES.join(",");
  /** The most on one page, whatever the request asks for. */
  perPage = 200;
  /** Every request: the method and its query. */
  readonly calls: { method: string; query: Record<string, string> }[] = [];
  /** What was sent, word for word. */
  readonly posts: Json[] = [];
  /** Answers instead of the data, by method. Undefined: answer as usual. */
  readonly refuse = new Map<string, (query: URLSearchParams) => Response | undefined>();

  say(chat: string, message: FakeMessage): void {
    const all = this.#messages.get(chat) ?? [];
    all.push({ type: "message", user: "U0ANN", text: `text ${message.ts}`, ...message });
    all.sort((a, b) => Number(a.ts) - Number(b.ts));
    this.#messages.set(chat, all);
  }

  change(chat: string, ts: string, change: Json): void {
    const all = this.#messages.get(chat) ?? [];
    this.#messages.set(
      chat,
      all.map((m) => (m.ts === ts ? { ...m, ...change } : m)),
    );
  }

  readonly fetch: HttpFetch = async (href, init) => {
    const url = new URL(href);
    const q = url.searchParams;
    const method = url.pathname.replace("/api/", "");
    this.calls.push({ method, query: Object.fromEntries(q) });
    const refused = this.refuse.get(method)?.(q);
    if (refused) return refused;
    if (init.method === "POST") {
      if (method !== "chat.postMessage") return failed("unknown_method");
      const post = JSON.parse(String(init.body)) as Json;
      this.posts.push(post);
      return Response.json({ ok: true, channel: post.channel, ts: "1700009999.000100" });
    }
    if (method === "auth.test") {
      const url = "https://acme.slack.com/";
      const headers = this.scopes === null ? {} : { "x-oauth-scopes": this.scopes };
      return Response.json({ ok: true, user_id: this.me, team_id: "T01", url }, { headers });
    }
    if (method === "users.conversations") return this.#page(q, "channels", this.chats);
    if (method === "users.info") {
      const user = this.people.get(q.get("user") ?? "");
      return user ? Response.json({ ok: true, user }) : failed("user_not_found");
    }
    const all = this.#messages.get(q.get("channel") ?? "") ?? [];
    const oldest = Number(q.get("oldest") ?? 0);
    if (method === "conversations.history") {
      const top = all
        .filter((m) => !m.thread_ts || m.thread_ts === m.ts || m.subtype === "thread_broadcast")
        .filter((m) => Number(m.ts) > oldest)
        .map((m) => {
          const last = all.filter((r) => r.thread_ts === m.ts && r.ts !== m.ts).at(-1);
          return last ? { ...m, thread_ts: m.ts, reply_count: 1, latest_reply: last.ts } : m;
        });
      return this.#page(q, "messages", top.reverse());
    }
    if (method === "conversations.replies") {
      const root = all.filter((m) => m.ts === q.get("ts"));
      const replies = all.filter(
        (m) => m.thread_ts === q.get("ts") && m.ts !== m.thread_ts && Number(m.ts) > oldest,
      );
      return this.#page(q, "messages", [...root, ...replies]);
    }
    return failed("unknown_method");
  };

  #page(q: URLSearchParams, key: string, all: Json[]): Response {
    const from = Number(q.get("cursor")?.replace("page-", "") ?? 0);
    const end = from + Math.min(this.perPage, Number(q.get("limit")));
    const next_cursor = end < all.length ? `page-${end}` : "";
    return Response.json({
      ok: true,
      [key]: all.slice(from, end),
      response_metadata: { next_cursor },
    });
  }
}

export const failed = (error: string, init: ResponseInit = {}): Response =>
  Response.json({ ok: false, error }, init);
