import path from "node:path";
import { AuditLog, ConnectorHost, isRemoval, type RawItem, SecretStore } from "@deskos/core";
import { FakeClock, FakeKeychain } from "@deskos/testkit";
import { builtInConnectors, secretKey, secretSlot } from "../connectors.ts";
import type { Recording } from "./record.ts";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Serves recorded answers in place of a service: each request gets the next
 * unused answer with its method and path, so a listing over several pages
 * comes back in order. A request with none left answers 404 and is noted.
 * Test use only.
 */
export class ReplayFetch {
  readonly #left: Recording["exchanges"];
  readonly unanswered: string[] = [];

  constructor(exchanges: Recording["exchanges"]) {
    this.#left = [...exchanges];
  }

  readonly fetch: Fetch = async (href, init) => {
    const url = new URL(href);
    const method = (init.method ?? "GET").toUpperCase();
    const at = this.#left.findIndex(
      (r) => new URL(r.url, url).pathname === url.pathname && r.method === method,
    );
    if (at < 0) {
      this.unanswered.push(`${url.pathname}${url.search}`);
      return Response.json({ message: "Not Found" }, { status: 404 });
    }
    const [answer] = this.#left.splice(at, 1) as [Recording["exchanges"][number]];
    const empty = answer.status === 204 || answer.status === 304;
    const body = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
    return new Response(empty ? null : body, { status: answer.status, headers: answer.headers });
  };
}

/** Reads a recording back through the connector it came from, on its own day. */
export async function replayRecording(
  recording: Recording,
  dir: string,
): Promise<{ items: RawItem[]; counts: Record<string, number>; unanswered: string[] }> {
  const { connector: entry } = recording;
  const clock = new FakeClock(Date.parse(recording.recorded_at));
  const internalDir = path.join(dir, ".deskos");
  const secrets = new SecretStore({
    internalDir,
    workspaceId: "replay",
    keychain: new FakeKeychain(),
  });
  // Whatever the connector signs in with: the recording kept none of it.
  await secrets.set(secretKey(entry.id, "token"), ["replayed", "token", "value"].join("-"));
  if (recording.scopes) {
    await secrets.set(
      secretKey(entry.id, "oauth"),
      JSON.stringify({
        version: 1,
        provider: entry.provider,
        client_id: entry.client_id,
        access_token: "replayed",
        expires_at: null,
        refresh_token: null,
        scopes: recording.scopes,
      }),
    );
  }
  const replay = new ReplayFetch(recording.exchanges);
  const factory = builtInConnectors({ fetch: replay.fetch }).get(entry.provider);
  if (!factory) throw new Error(`unknown provider ${entry.provider}`);
  const built = factory(entry, {
    secret: (name) => secretSlot(secrets, entry.id, name),
    stateDir: path.join(dir, "state"),
    clock,
  });
  const host = new ConnectorHost({
    workspaceId: "replay",
    audit: new AuditLog({ internalDir, workspaceId: "replay", clock }),
    clock,
  });
  await host.add(built.connector, { capabilities: ["read"] });
  const items: RawItem[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const got = await host.read(entry.id, cursor);
    items.push(...got.items);
    cursor = got.next;
    if (!got.more || got.next === null) break;
  }
  const counts: Record<string, number> = {};
  for (const item of items) {
    if (!isRemoval(item)) counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  }
  return { items, counts, unanswered: replay.unanswered };
}
