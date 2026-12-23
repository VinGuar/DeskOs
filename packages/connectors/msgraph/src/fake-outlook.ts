import type { HttpFetch } from "./client.ts";

type Json = Record<string, unknown>;
export interface FakeMail extends Json {
  id: string;
  /** A well-known name. Default `inbox`. */
  folder?: string;
  receivedDateTime?: string;
  attachments?: Json[];
}

const BASE = "https://graph.microsoft.com/v1.0/me";
const fail = (status: number, code: string) => Response.json({ error: { code } }, { status });

/**
 * A scripted mailbox behind the requests the connector makes, with Graph's
 * lists of changes per folder. Test use only.
 */
export class FakeOutlook {
  readonly folders = new Set([
    "inbox",
    "sentitems",
    "archive",
    "deleteditems",
    "junkemail",
    "recoverableitemsdeletions",
  ]);
  /** Newest first. */
  #messages: (FakeMail & { folder: string })[] = [];
  readonly #changes: { folder: string; id: string; removed: boolean }[] = [];
  pageSize = 50;
  /** Folder ids start with it: another account has others. */
  account = "f";
  /** Every request: a folder's changes as `<folder>?`, else the last path part. */
  readonly calls: { what: string; url: URL; prefer: string }[] = [];
  /** What was sent, word for word. */
  readonly posts: string[] = [];
  /** Answers instead of the data, by the same names. Undefined: answer as usual. */
  readonly refuse = new Map<string, (url: URL) => Response | undefined>();

  add(message: FakeMail): void {
    const folder = message.folder ?? "inbox";
    this.#messages.unshift({
      receivedDateTime: "2026-01-01T00:00:00Z",
      isRead: true,
      ...message,
      folder,
    });
    this.#changes.push({ folder, id: message.id, removed: false });
  }

  change(id: string, fields: Json): void {
    const message = this.#find(id);
    Object.assign(message, fields);
    this.#changes.push({ folder: message.folder, id, removed: false });
  }

  move(id: string, folder: string): void {
    const message = this.#find(id);
    this.#changes.push({ folder: message.folder, id, removed: true });
    message.folder = folder;
    this.#changes.push({ folder, id, removed: false });
  }

  delete(id: string): void {
    this.#changes.push({ folder: this.#find(id).folder, id, removed: true });
    this.#messages = this.#messages.filter((m) => m.id !== id);
  }

  #find(id: string): FakeMail & { folder: string } {
    const found = this.#messages.find((m) => m.id === id);
    if (!found) throw new Error(`no message ${id}`);
    return found;
  }

  readonly fetch: HttpFetch = async (href, init) => {
    const url = new URL(href);
    if (!href.startsWith(`${BASE}/`)) return new Response("", { status: 500 });
    const parts = url.pathname.split("/").slice(3).map(decodeURIComponent);
    const isDelta = parts.at(-1) === "delta";
    const what = isDelta ? `${parts[1]}?` : (parts.at(-1) as string);
    this.calls.push({ what, url, prefer: new Headers(init.headers).get("prefer") ?? "" });
    const refused = this.refuse.get(what)?.(url);
    if (refused) return refused;
    if (init.method === "POST") {
      if (what !== "sendMail") return fail(404, "ErrorItemNotFound");
      this.posts.push(String(init.body));
      return new Response(null, { status: 202 });
    }
    const [kind, id = ""] = parts;
    if (kind === "mailFolders") {
      if (!this.folders.has(id)) return fail(404, "ErrorFolderNotFound");
      return Response.json(
        isDelta ? this.#delta(id, url.searchParams) : { id: `${this.account}-${id}` },
      );
    }
    const message = this.#messages.find((m) => m.id === id);
    if (!message) return fail(404, "ErrorItemNotFound");
    const { folder, attachments = [], ...rest } = message;
    if (what === "attachments") return Response.json({ value: attachments });
    return Response.json({
      ...rest,
      parentFolderId: `${this.account}-${folder}`,
      hasAttachments: attachments.length > 0,
    });
  };

  #delta(folder: string, q: URLSearchParams): Json {
    // A token: where the changes start (-1: everything there is), how far they go, and the place on the way.
    const token = (q.get("$skiptoken") ?? q.get("$deltatoken"))?.split(".").map(Number);
    const [start = -1, end = this.#changes.length, at = 0, since = 0] = token ?? [
      -1,
      this.#changes.length,
      0,
      Date.parse(q.get("$filter")?.replace("receivedDateTime ge ", "") ?? ""),
    ];
    const all =
      start < 0
        ? this.#messages
            .filter((m) => m.folder === folder && Date.parse(m.receivedDateTime ?? "") >= since)
            .map((m) => ({ id: m.id, subject: m.subject ?? null }))
        : this.#changes
            .slice(start, end)
            .filter((c) => c.folder === folder)
            .map((c) => ({
              id: c.id,
              ...(c.removed ? { "@removed": { reason: "deleted" } } : {}),
            }));
    const to = at + this.pageSize;
    const link = `${BASE}/mailFolders/${folder}/messages/delta`;
    return {
      value: all.slice(at, to),
      ...(to < all.length
        ? { "@odata.nextLink": `${link}?$skiptoken=${start}.${end}.${to}.${since}` }
        : { "@odata.deltaLink": `${link}?$deltatoken=${end}` }),
    };
  }
}
