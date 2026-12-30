/**
 * F4 AC4: no message is sent without an approval. Every way the app has to
 * send one is tried here before, without, and after an approval. The pull
 * request after a push, the only other act, is in `pull-requests.test.ts`. The first test
 * fails when the code gets a new way to send.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpFetch } from "@deskos/connector-github";
import {
  type Approval,
  CHAT_APPROVAL_SOURCE,
  PackCatalog,
  TRIAGE_APPROVAL_SOURCE,
} from "@deskos/core";
import { FakeChatModel, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { builtInConnectors } from "./connectors.ts";
import { Daemon } from "./daemon.ts";
import { PULL_REQUEST_SOURCE } from "./pull-requests.ts";
import { OWNER } from "./workspace-runtime.ts";

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON in assertions; the expectations check the shapes.
type Loose = any;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** Shipped source files that hold this, as `path: how often`. */
function holding(pattern: RegExp): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const at = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (!["node_modules", "dist", "e2e", "testkit", "contract"].includes(e.name)) walk(at);
      } else if (/\.tsx?$/.test(e.name) && !/\.(test|fixture)\.|^fake-/.test(e.name)) {
        const count = readFileSync(path.join(ROOT, at), "utf8").match(pattern)?.length ?? 0;
        if (count > 0) found.push(`${at}: ${count}`);
      }
    }
  };
  for (const dir of ["packages", "apps"]) walk(dir);
  return found.sort();
}

it("the code has these ways to send and no other", () => {
  // Acts run in one place, with the approval the inbox gave.
  expect(holding(/\.act\(/g)).toEqual(["packages/core/src/connectors/connector-requests.ts: 1"]);
  // Who asks for them. One more here needs a test below.
  expect(holding(/new ConnectorRequests\(/g)).toEqual([
    "apps/daemon/src/pull-requests.ts: 1",
    "packages/core/src/chat/proposal-actions.ts: 1",
    "packages/core/src/triage/replies.ts: 1",
  ]);
  const sources = [CHAT_APPROVAL_SOURCE, TRIAGE_APPROVAL_SOURCE, PULL_REQUEST_SOURCE];
  expect(new Set(sources).size).toBe(3);
  // The writes connectors know, each in the `act` of its connector.
  expect(holding(/\.post\(\s*writes\./g)).toEqual([
    "packages/connectors/github/src/connector.ts: 2",
    "packages/connectors/google/src/gmail.ts: 1",
    "packages/connectors/msgraph/src/outlook.ts: 1",
    "packages/connectors/slack/src/connector.ts: 1",
  ]);
});

const NOW = new Date(Date.now() - 60_000).toISOString();
const person = (login: string, id: number) => ({ login, id });
const answers: Record<string, unknown> = {
  "/user": person("octo", 1),
  "/repos/octo/garden/pulls": [
    {
      id: 900,
      number: 12,
      state: "open",
      title: "Pond filter",
      body: "",
      html_url: "https://github.com/octo/garden/pull/12",
      user: person("ana", 4),
      created_at: NOW,
      updated_at: NOW,
      closed_at: null,
      merged_at: null,
      requested_reviewers: [person("octo", 1)],
      head: { ref: "topic", sha: "a".repeat(40) },
      base: { ref: "main", sha: "b".repeat(40) },
    },
  ],
  "/graphql": { data: { repository: { open: { nodes: [] }, closed: { nodes: [] } } } },
};

async function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  /** Everything that is not a read. */
  const sent: { path: string; body: Loose }[] = [];
  const github: HttpFetch = async (href, init) => {
    const { pathname } = new URL(href);
    if ((init?.method ?? "GET") === "GET" || pathname === "/graphql") {
      return Response.json(answers[pathname] ?? []);
    }
    sent.push({ path: pathname, body: JSON.parse(String(init?.body)) });
    return Response.json({ id: 77, html_url: "https://github.com/x" }, { status: 201 });
  };
  const configDir = path.join(t.dir, "config");
  mkdirSync(configDir, { recursive: true });
  const gh = {
    id: "gh",
    kind: "vcs",
    provider: "github",
    repositories: ["octo/garden"],
    capabilities: ["read", "draft", "act"],
    act_types: ["comment"],
  };
  const workspace = { id: "a", name: "a", type: "side-project", path: path.join(t.dir, "a") };
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ workspaces: [{ ...workspace, connectors: [gh] }] }),
  );
  const daemon = await Daemon.start({
    configDir,
    keychain: new FakeKeychain(),
    catalog: new PackCatalog([]),
    port: 0,
    chatModel: new FakeChatModel(() =>
      ["It waits [S1].", "::: proposal reply", "to: S1", "---", "Looks good.", ":::"].join("\n"),
    ),
    connectorProviders: builtInConnectors({ fetch: github }),
    syncConnectors: false,
    onError: () => {},
  });
  cleanups.push(() => daemon.stop(0));
  const w = daemon.workspace("a");
  if (!w) throw new Error("the workspace did not open");
  await w.setConnectorToken("gh", ["fake", "one", "value"].join("-"), OWNER);
  expect(await w.sync.sync("gh")).toMatchObject({ outcome: "ok" });
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`${daemon.url}/api/workspaces/a${p}`, {
      method,
      headers: {
        authorization: `Bearer ${daemon.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as Loose };
  };
  return { w, call, sent };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Each asks for a reply as the owner does, and gives the id of the request. */
const paths: Record<string, (s: Setup) => Promise<string>> = {
  async triage(s) {
    const [item] = (await s.call("GET", "/triage")).json.items;
    const body = { thread: item.thread, item: item.id, text: "Looks good." };
    const got = await s.call("POST", "/triage/reply", body);
    expect(got.status, JSON.stringify(got.json)).toBe(201);
    return got.json.request;
  },
  async chat(s) {
    const h = await s.w.chat.ask({ question: "What about the pond filter?" });
    const answer = await h.done;
    const at = `/chats/${h.conversation_id}/messages/${answer.id}/proposals/P1/accept`;
    const got = await s.call("POST", at, {});
    expect(got.status, JSON.stringify(got.json)).toBe(200);
    return got.json.proposal.result.ref;
  },
};

describe.each(Object.entries(paths))("a reply from %s", (source, ask) => {
  it("is sent once, after the owner approved it, and in no other way", async () => {
    const s = await setup();
    const act = (approval: unknown) => s.w.connectors.act(approval as Approval);

    const rejected = await ask(s);
    const [request] = s.w.pending();
    expect(request).toMatchObject({ id: rejected, source });
    // The request itself, and an approval nobody gave.
    await expect(act(request)).rejects.toThrow();
    await expect(act({ ...request, kind: "approval", approved_by: OWNER })).rejects.toThrow();
    expect((await s.call("POST", `/approvals/${rejected}/reject`, {})).status).toBe(200);
    expect((await s.call("POST", `/approvals/${rejected}/approve`, {})).status).not.toBe(200);

    const id = await ask(s);
    await s.w.pause();
    expect((await s.call("POST", `/approvals/${id}/approve`, {})).status).toBe(409);
    s.w.resume();
    expect(s.sent).toEqual([]);

    const approval = await s.w.approve(id);
    await expect.poll(() => s.sent.length, { timeout: 10_000 }).toBe(1);
    // The approval is used up.
    await expect(act(approval)).rejects.toThrow();
    expect(s.sent).toEqual([
      { path: "/repos/octo/garden/issues/12/comments", body: { body: "Looks good." } },
    ]);
  });
});
