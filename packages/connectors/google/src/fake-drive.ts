import type { HttpFetch } from "./client.ts";

type Json = Record<string, unknown>;
export interface FakeFile extends Json {
  id: string;
  /** What an export gives. */
  text?: string;
}

export const DOC = "application/vnd.google-apps.document";
export const SLIDES = "application/vnd.google-apps.presentation";

/**
 * A scripted Drive behind the four requests the connector makes, with Google's
 * paging. A file has one place in the list of changes: that of its last one.
 * Test use only.
 */
export class FakeDrive {
  /** Latest edit first, as the connector asks for them. */
  #files: FakeFile[] = [];
  #changes: { at: number; change: Json & { fileId: string } }[] = [];
  #at = 100;
  /** Changes on one page, unless the request asks for fewer. */
  changesPerPage = 100;
  /** Every request: what it asks for (a file's id for its text), and its query. */
  readonly calls: { what: string; query: Record<string, string> }[] = [];
  /** Answers instead of the data, by what is asked for. Undefined: answer as usual. */
  readonly refuse = new Map<string, (query: URLSearchParams) => Response | undefined>();

  /** Adds a file, or edits it. */
  put(file: FakeFile): void {
    const old = this.#files.find((f) => f.id === file.id);
    // Like Drive, every edit gives the file a new time.
    const modifiedTime = new Date(Date.UTC(2026, 0, 1) + this.#at * 1000).toISOString();
    const now = { name: file.id, mimeType: DOC, trashed: false, ...old, modifiedTime, ...file };
    this.#files = [now, ...this.#files.filter((f) => f.id !== file.id)];
    this.change({ fileId: file.id, removed: false });
  }

  /** Deleted for good, or no longer shared. */
  remove(id: string): void {
    this.#files = this.#files.filter((f) => f.id !== id);
    this.change({ fileId: id, removed: true });
  }

  change(change: Json & { fileId: string }): void {
    this.#changes = this.#changes.filter((c) => c.change.fileId !== change.fileId);
    this.#changes.push({ at: this.#at++, change: { changeType: "file", ...change } });
  }

  readonly fetch: HttpFetch = async (href) => {
    const url = new URL(href);
    const q = url.searchParams;
    const base = "https://www.googleapis.com/drive/v3/";
    if (!href.startsWith(base)) return new Response("", { status: 500 });
    const [first, second] = url.pathname.replace("/drive/v3/", "").split("/");
    const what = second ?? (first as string);
    this.calls.push({ what, query: Object.fromEntries(q) });
    const refused = this.refuse.get(what)?.(q);
    if (refused) return refused;
    if (what === "startPageToken") return Response.json({ startPageToken: String(this.#at) });
    if (what === "files") {
      const listed = this.#files.filter(
        (f) => !f.trashed && q.get("q")?.includes(`mimeType = '${f.mimeType}'`),
      );
      const from = Number(q.get("pageToken")?.replace("page-", "") ?? 0);
      const end = from + Number(q.get("pageSize"));
      const more = end < listed.length ? { nextPageToken: `page-${end}` } : {};
      return Response.json({ files: listed.slice(from, end).map(strip), ...more });
    }
    if (what === "changes") {
      const since = this.#changes.filter((c) => c.at >= Number(q.get("pageToken")));
      const size = Math.min(this.changesPerPage, Number(q.get("pageSize")));
      const next = since[size];
      const changes = since.slice(0, size).map(({ change }) => {
        const file = this.#files.find((f) => f.id === change.fileId);
        return { ...change, ...(file ? { file: strip(file) } : {}) };
      });
      const place = next
        ? { nextPageToken: String(next.at) }
        : { newStartPageToken: String(this.#at) };
      return Response.json({ changes, ...place });
    }
    const file = this.#files.find((f) => f.id === what);
    if (!file) return Response.json({ error: {} }, { status: 404 });
    return new Response(file.text ?? `text of ${file.id}`, {
      headers: { "content-type": "text/plain" },
    });
  };
}

const strip = ({ text: _, ...file }: FakeFile): Json => file;
