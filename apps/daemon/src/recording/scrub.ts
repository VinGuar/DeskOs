/**
 * Scrubbing a recorded answer before it is kept (M4-T08 part 3). Deny by
 * default: every string is replaced unless its key is one a replay needs and
 * that says nothing about anybody (ids, kinds, states, times, page and sync
 * tokens). Numbers and true or false stay. Email addresses are replaced
 * wherever they are, also under kept keys and in addresses asked for. Names
 * the owner gave in the config (repositories, channels) are replaced the same
 * way everywhere, so the replayed connector still finds what it was told to
 * read. One scrub gives the same stand-in to the same value throughout.
 */

/** Keys of secrets: always replaced, whatever they hold. */
const SECRET =
  /^(access_?token|refresh_?token|id_?token|token|client_?secret|secret|password|authorization|cookie|set-cookie|api_?key|private_?key)$/i;

/** Keys whose text a replay needs and that says nothing about anybody. */
const KEEP_EXACT = new Set([
  "id",
  "ids",
  "kind",
  "type",
  "status",
  "state",
  "state_reason",
  "subtype",
  "conclusion",
  "event",
  "etag",
  "mimeType",
  "eventType",
  "responseStatus",
  "visibility",
  "transparency",
  "sha",
  "head_sha",
  "commit_id",
  "ts",
  "thread_ts",
  "latest_reply",
  "channel",
  "user",
  "team",
  "bot_id",
  "next_cursor",
  "cursor",
  "historyId",
  "labelIds",
  "internalDate",
  "sizeEstimate",
  "@odata.nextLink",
  "@odata.deltaLink",
  "@odata.type",
  "@odata.context",
  "@removed",
  "reason",
  "date",
  "dateTime",
  "timeZone",
  "updated",
  "created",
  "error",
  "ok",
  "warning",
  "permission",
  "role",
  "accessRole",
  "importance",
  "isRead",
  "isDraft",
  "showAs",
  "contentType",
  "file_id",
  "nextPageToken",
  "pageToken",
  "nextSyncToken",
  "syncToken",
  "newStartPageToken",
  "startPageToken",
  "protocolVersion",
]);

/** Kept by their form: `..._id`, `...Id`, `..._at`, `...Time`, `...Date`, `...Token` (page and sync), `...Ids`. */
const KEEP_FORM = /(_id|Id|_ids|Ids|_at|At|Time|Date|Token|_token_type|_count|Count)$/;

/** Mail headers whose value a reader needs and that name nobody. */
const SAFE_HEADERS = new Set([
  "content-type",
  "content-transfer-encoding",
  "content-disposition",
  "mime-version",
  "date",
  "precedence",
  "list-id",
  "auto-submitted",
]);

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const INSTANT = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const BASE64URL = /^[A-Za-z0-9_-]{16,}={0,2}$/;

export interface ScrubOptions {
  /** Names to replace everywhere, also inside other text: given by the owner in the config. */
  readonly aliases?: ReadonlyMap<string, string>;
}

/** One recording's scrubber. Use the same one for all its answers and its addresses. */
export class Scrubber {
  readonly #standIns = new Map<string, string>();
  readonly #emails = new Map<string, string>();
  readonly #aliases: [string, string][];
  #count = 0;

  constructor(opts: ScrubOptions = {}) {
    // Longest first, so a name that holds another is replaced whole.
    this.#aliases = [...(opts.aliases ?? new Map())].sort((a, b) => b[0].length - a[0].length);
  }

  /** Every value that was replaced, for a check that none of them is left. */
  replaced(): string[] {
    return [...this.#standIns.keys(), ...this.#emails.keys(), ...this.#aliases.map(([a]) => a)];
  }

  /** A JSON answer, scrubbed. */
  value(v: unknown, key = ""): unknown {
    if (typeof v === "string") return this.#string(v, key);
    if (Array.isArray(v)) return v.map((x) => this.value(x, key));
    if (typeof v !== "object" || v === null) return v;
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    // A mail header: its name stays, its value only if it names nobody.
    if (keys.length === 2 && typeof o.name === "string" && typeof o.value === "string") {
      const safe = SAFE_HEADERS.has(o.name.toLowerCase());
      return {
        name: o.name,
        value: safe ? this.#emailsIn(o.value) : this.#string(o.value, "header"),
      };
    }
    const out: Record<string, unknown> = {};
    for (const k of keys) out[this.text(k)] = this.value(o[k], k);
    return out;
  }

  /** A path, a query, or a name: the config's names and every address replaced. */
  text(s: string): string {
    let out = s;
    for (const [name, alias] of this.#aliases) out = out.split(name).join(alias);
    for (const [name, alias] of this.#aliases) {
      out = out.split(encodeURIComponent(name)).join(encodeURIComponent(alias));
    }
    return this.#emailsIn(out);
  }

  #string(s: string, key: string): string {
    if (SECRET.test(key)) return "[secret]";
    const kept = this.text(s);
    if (KEEP_EXACT.has(key) || KEEP_FORM.test(key) || INSTANT.test(s)) return kept;
    if (kept !== s && this.#onlyAliases(kept)) return kept;
    if (s.trim() === "") return s;
    const known = this.#standIns.get(s);
    if (known !== undefined) return known;
    const n = ++this.#count;
    let standIn: string;
    const emails = s.match(EMAIL);
    if (emails) standIn = emails.map((e) => this.#email(e)).join(", ");
    else if (/^https?:\/\//.test(s)) standIn = `https://example.com/scrubbed/${n}`;
    else if (BASE64URL.test(s) && s.length >= 24) {
      standIn = Buffer.from(`Scrubbed text ${n}.`).toString("base64url");
    } else standIn = `${key || "text"} ${n}`;
    this.#standIns.set(s, standIn);
    return standIn;
  }

  /** Nothing but the owner's names, replaced, and punctuation: `#name-1`, `acme/repo-1`. */
  #onlyAliases(s: string): boolean {
    let rest = s;
    for (const [, alias] of this.#aliases) rest = rest.split(alias).join("");
    return /^[#@\s/:.,-]*$/.test(rest);
  }

  #emailsIn(s: string): string {
    return s.replace(EMAIL, (e) => this.#email(e));
  }

  #email(e: string): string {
    const lower = e.toLowerCase();
    if (/@(example\.(com|org|net)|[\w-]+\.example)$/.test(lower)) return e;
    let alias = this.#emails.get(lower);
    if (alias === undefined) {
      alias = `person${this.#emails.size + 1}@example.com`;
      this.#emails.set(lower, alias);
    }
    return alias;
  }
}
