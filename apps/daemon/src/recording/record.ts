import path from "node:path";
import {
  AuditLog,
  type Clock,
  ConnectorHost,
  isRemoval,
  type Keychain,
  type RawItem,
  SecretStore,
  systemClock,
} from "@deskos/core";
import { z } from "zod";
import {
  builtInConnectors,
  type ConnectorEntry,
  connectorEntrySchema,
  secretKey,
  secretSlot,
} from "../connectors.ts";
import { Scrubber } from "./scrub.ts";

/**
 * Recording a connector's real answers for its contract tests (M4-T08 part
 * 3). One read of a configured connector, as the daemon would do it, with a
 * fetch that keeps each answer. Sign-in traffic is never kept. Everything
 * kept is scrubbed (`Scrubber`) before it leaves memory, and the state the
 * connector writes goes to a throwaway folder, so the workspace's own sync is
 * untouched. See DECISIONS.md "Connector contract tests".
 */

export const RECORDING_FORMAT = 1;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** One answer as the service gave it, scrubbed. */
export const exchangeSchema = z.object({
  method: z.string(),
  /** Path and query, scrubbed. */
  url: z.string(),
  status: z.number().int(),
  headers: z.record(z.string(), z.string()),
  /** JSON, or text that stands in for what was not JSON. */
  body: z.unknown(),
});
export type Exchange = z.output<typeof exchangeSchema>;

export const recordingSchema = z.object({
  format: z.literal(RECORDING_FORMAT),
  recorded_at: z.iso.datetime(),
  /** The config entry, with the owner's names replaced as in the answers. */
  connector: connectorEntrySchema,
  /** Of a browser sign-in: what it was allowed. A replay signs in with these. */
  scopes: z.array(z.string()).optional(),
  exchanges: z.array(exchangeSchema),
  /** What the read brought in, by kind, for the replay to compare with. */
  items: z.record(z.string(), z.number().int()),
});
export type Recording = z.output<typeof recordingSchema>;

/** Hosts and paths of signing in: never kept, they carry tokens. */
const SIGN_IN = /^(oauth2\.googleapis\.com|accounts\.google\.com|login\.microsoftonline\.com)$/;
const KEPT_HEADERS = ["content-type", "link", "etag", "retry-after"];
/** Sources on this machine or its programs: their tests use files, not recordings. */
const LOCAL = new Set(["folder", "mail-files", "mcp", "paste"]);
const CONFIG_FIELDS = new Set(["id", "kind", "provider", "enabled", "capabilities", "act_types"]);

function isSignIn(url: URL): boolean {
  return SIGN_IN.test(url.hostname) || /\/(token|oauth[^/]*)$/.test(url.pathname);
}

/** The names the owner gave in an entry, each with a stand-in in the same form. */
export function aliasesOf(entry: ConnectorEntry): Map<string, string> {
  const out = new Map<string, string>();
  const add = (value: string) => {
    const name = value.replace(/^#/, "").trim();
    if (name.length < 3 || out.has(name)) return;
    const n = out.size + 1;
    out.set(name, /^[\w.-]+\/[\w.-]+$/.test(name) ? `acme/repo-${n}` : `name-${n}`);
  };
  for (const [key, value] of Object.entries(entry)) {
    if (CONFIG_FIELDS.has(key)) continue;
    if (typeof value === "string") add(value);
    if (Array.isArray(value)) for (const v of value) if (typeof v === "string") add(v);
  }
  return out;
}

/** Keeps every answer but sign-in ones, unscrubbed, in memory only. */
export class RecordingFetch {
  readonly #inner: Fetch;
  readonly kept: { method: string; url: URL; status: number; headers: Headers; text: string }[] =
    [];

  constructor(inner: Fetch) {
    this.#inner = inner;
  }

  readonly fetch: Fetch = async (href, init) => {
    const res = await this.#inner(href, init);
    const url = new URL(href);
    if (isSignIn(url)) return res;
    const text = await res.text();
    this.kept.push({
      method: (init.method ?? "GET").toUpperCase(),
      url,
      status: res.status,
      headers: res.headers,
      text,
    });
    const empty = res.status === 204 || res.status === 304;
    return new Response(empty ? null : text, { status: res.status, headers: res.headers });
  };
}

/** What `RecordingFetch` kept, scrubbed. */
export function scrubExchanges(fetch: RecordingFetch, scrubber: Scrubber): Exchange[] {
  return fetch.kept.map((k) => {
    const headers: Record<string, string> = {};
    for (const name of KEPT_HEADERS) {
      const value = k.headers.get(name);
      if (value !== null) headers[name] = scrubber.text(value);
    }
    const type = k.headers.get("content-type") ?? "";
    let body: unknown = "";
    if (k.text !== "") {
      if (/json/i.test(type)) {
        try {
          body = scrubber.value(JSON.parse(k.text));
        } catch {
          body = "(not JSON, not kept)";
        }
      } else {
        body = "Scrubbed text.";
      }
    }
    return {
      method: k.method,
      url: scrubber.text(`${k.url.pathname}${k.url.search}`),
      status: k.status,
      headers,
      body,
    };
  });
}

export interface RecordOptions {
  /** The workspace's folder: its `.deskos` holds the sealed values. */
  workspacePath: string;
  workspaceId: string;
  entry: ConnectorEntry;
  keychain: Keychain;
  /** Where the connector's own state goes for this read. Thrown away after. */
  scratchDir: string;
  fetch?: Fetch;
  clock?: Clock;
  /** Reads at most this many pages. */
  maxPages?: number;
}

/** Reads the connector once to the end and returns the scrubbed recording. */
export async function recordConnector(opts: RecordOptions): Promise<Recording> {
  const clock = opts.clock ?? systemClock;
  const recordedAt = new Date(clock.now()).toISOString();
  const internalDir = path.join(opts.workspacePath, ".deskos");
  const secrets = new SecretStore({
    internalDir,
    workspaceId: opts.workspaceId,
    keychain: opts.keychain,
  });
  const recorder = new RecordingFetch(opts.fetch ?? ((url, init) => fetch(url, init)));
  const scratch = path.join(opts.scratchDir, "state");
  // The workspace's own audit log is left alone: this read is not one of its syncs.
  const host = new ConnectorHost({
    workspaceId: opts.workspaceId,
    audit: new AuditLog({
      internalDir: path.join(opts.scratchDir, "audit"),
      workspaceId: opts.workspaceId,
    }),
    clock,
  });
  if (LOCAL.has(opts.entry.provider)) {
    throw new Error(`${opts.entry.provider} reads nothing over the network: nothing to record`);
  }
  const providers = builtInConnectors({ fetch: recorder.fetch });
  const factory = providers.get(opts.entry.provider);
  if (!factory) throw new Error(`unknown provider ${JSON.stringify(opts.entry.provider)}`);
  const built = factory(opts.entry, {
    secret: (name) => secretSlot(secrets, opts.entry.id, name),
    stateDir: scratch,
    clock,
  });
  await host.add(built.connector, { capabilities: ["read"] });
  const items: RawItem[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < (opts.maxPages ?? 50); page++) {
    const got = await host.read(opts.entry.id, cursor);
    items.push(...got.items);
    cursor = got.next;
    if (!got.more || got.next === null) break;
  }
  const scopes = await grantScopes(secrets, opts.entry.id);
  const aliases = aliasesOf(opts.entry);
  const scrubber = new Scrubber({ aliases });
  const exchanges = scrubExchanges(recorder, scrubber);
  // The config's own fields stay; the owner's names and anything else are scrubbed.
  const connector: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(opts.entry)) {
    connector[key] = CONFIG_FIELDS.has(key) ? value : scrubber.value(value, key);
  }
  const counts: Record<string, number> = {};
  for (const item of items) {
    if (!isRemoval(item)) counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  }
  const recording: Recording = {
    format: RECORDING_FORMAT,
    recorded_at: recordedAt,
    connector: connectorEntrySchema.parse(connector),
    ...(scopes ? { scopes } : {}),
    exchanges,
    items: counts,
  };
  leftBehind(recording, scrubber);
  return recording;
}

async function grantScopes(secrets: SecretStore, id: string): Promise<string[] | undefined> {
  const stored = await secrets.get(secretKey(id, "oauth"));
  if (stored === null) return undefined;
  const parsed = z.object({ scopes: z.array(z.string()) }).safeParse(JSON.parse(stored));
  return parsed.success ? parsed.data.scopes : undefined;
}

/** Refuses a recording in which a replaced value is still there. */
export function leftBehind(recording: Recording, scrubber: Scrubber): void {
  const text = JSON.stringify(recording);
  const left = scrubber
    .replaced()
    .filter((v) => v.length >= 4 && text.includes(JSON.stringify(v).slice(1, -1)));
  if (left.length > 0) {
    throw new Error(
      `the scrubbed recording still holds ${left.length} replaced value(s); nothing was written`,
    );
  }
}
