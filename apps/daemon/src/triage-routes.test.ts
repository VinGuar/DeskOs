/**
 * M5-T03 part 3: the daemon lists what waits on the owner, out of what the
 * real connectors stored, joined across sources and within one workspace.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { HttpFetch } from "@deskos/connector-github";
import { PackCatalog, triageChangedTopic } from "@deskos/core";
import { swePack } from "@deskos/pack-swe";
import { FakeChatModel, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { builtInConnectors } from "./connectors.ts";
import { Daemon } from "./daemon.ts";
import { OWNER } from "./workspace-runtime.ts";

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON in assertions; the expectations check the shapes.
type Loose = any;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const NOW = new Date(Date.now() - 60_000).toISOString();
const PULL = "https://github.com/octo/garden/pull/12";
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
      html_url: PULL,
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
const scripted =
  (all: Record<string, unknown>): HttpFetch =>
  async (href) =>
    Response.json(all[new URL(href).pathname] ?? []);

async function setup(
  model = new FakeChatModel(() => ""),
  ai: object = {},
  github = scripted(answers),
) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const keychain = new FakeKeychain();
  const configDir = path.join(t.dir, "config");
  mkdirSync(configDir, { recursive: true });
  const talk = { id: "talk", kind: "chat", provider: "paste" };
  const gh = { id: "gh", kind: "vcs", provider: "github", repositories: ["octo/garden"] };
  const workspaces = Object.entries({ a: [talk, gh], b: [talk] }).map(([id, connectors]) => ({
    id,
    name: id,
    type: "side-project",
    path: path.join(t.dir, id),
    connectors,
    ...ai,
  }));
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ workspaces }));
  const start = () =>
    Daemon.start({
      configDir,
      keychain,
      catalog: new PackCatalog([swePack]),
      port: 0,
      chatModel: model,
      connectorProviders: builtInConnectors({ fetch: github }),
      syncConnectors: false,
    });
  const daemon = await start();
  cleanups.push(() => daemon.stop(0));
  const a = daemon.workspace("a");
  const b = daemon.workspace("b");
  if (!a || !b) throw new Error("workspaces did not open");
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`${daemon.url}/api${p}`, {
      method,
      headers: {
        authorization: `Bearer ${daemon.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as Loose };
  };
  const paste = async (ws: "a" | "b", text: string) => {
    const body = { text, from: "Kim", channel: "#plans" };
    expect((await call("POST", `/workspaces/${ws}/connectors/talk/pastes`, body)).status).toBe(201);
    expect(await (ws === "a" ? a : b).sync.sync("talk")).toMatchObject({ outcome: "ok" });
  };
  const list = async (ws: string) => {
    const got = await call("GET", `/workspaces/${ws}/triage`);
    expect(got.status, JSON.stringify(got.json)).toBe(200);
    return got.json;
  };
  const folder = (ws: string) => path.join(t.dir, ws, ".deskos", "triage-marks");
  return { daemon, a, b, call, paste, list, start, folder };
}

it("lists one item for a review and the message about it, in its workspace only", async () => {
  const s = await setup();
  expect(await s.list("a")).toEqual({ items: [], total: 0 });
  const told: string[] = [];
  s.daemon.bus.subscribe(triageChangedTopic, (e) => void told.push(e.workspace_id));

  await s.a.setConnectorToken("gh", ["fake", "one", "value"].join("-"), OWNER);
  expect(await s.a.sync.sync("gh")).toMatchObject({ outcome: "ok" });
  await s.paste("a", `Can you look at ${PULL} today?`);
  await expect.poll(() => told, { timeout: 5000 }).toEqual(["a"]);

  const { items, total } = await s.list("a");
  expect(total).toBe(1);
  expect(items[0]).toMatchObject({
    thread: "gh/octo/garden#12",
    sender: { name: "ana" },
    signals: ["review_asked"],
    priority: "blocking_someone",
    score: 45,
    reasons: [
      { code: "review_asked", points: 40 },
      { code: "elsewhere", points: 5 },
    ],
    also: [{ sender: { name: "Kim" }, ask: `Can you look at ${PULL} today?` }],
  });
  expect(items[0].evidence.map((e: Loose) => e.provider)).toEqual(["github", "paste"]);
  // What only the daemon needs stays there.
  for (const key of ["page", "links", "reply"]) {
    expect(items[0]).not.toHaveProperty(key);
    expect(items[0].also[0]).not.toHaveProperty(key);
  }

  expect(await s.list("b")).toEqual({ items: [], total: 0 });
  await s.paste("b", "Is the shed locked?");
  expect((await s.list("b")).items).toMatchObject([{ ask: "Is the shed locked?" }]);
  expect((await s.list("a")).total).toBe(1);
  expect((await s.call("GET", "/workspaces/nope/triage")).status).toBe(404);
});

it("puts what presses above what is newer", async () => {
  const s = await setup();
  await s.a.setConnectorToken("gh", ["fake", "one", "value"].join("-"), OWNER);
  await s.a.sync.sync("gh");
  await s.paste("a", "The shed is painted.");
  await s.paste("a", "Is the shed locked?");
  const { items } = await s.list("a");
  expect(items.map((i: Loose) => i.priority)).toEqual(["blocking_someone", "needs_reply", "fyi"]);
  for (const i of items) expect(i.reasons.length).toBeGreaterThan(0);
});

it("shows nothing of a connector that is off or whose items are gone", async () => {
  const s = await setup();
  await s.a.setConnectorToken("gh", ["fake", "one", "value"].join("-"), OWNER);
  await s.a.sync.sync("gh");
  await s.paste("a", `Can you look at ${PULL} today?`);
  expect((await s.list("a")).total).toBe(1);

  // The message stands by itself again.
  await s.a.connectors.configure("gh", { enabled: false });
  expect((await s.list("a")).items).toMatchObject([{ sender: { name: "Kim" } }]);
  await s.a.synced.clear("talk");
  expect(await s.list("a")).toEqual({ items: [], total: 0 });
});

describe("wrong priority", () => {
  const PRIORITY = "/workspaces/a/triage/priority";
  async function review() {
    const s = await setup();
    await s.a.setConnectorToken("gh", ["fake", "one", "value"].join("-"), OWNER);
    await s.a.sync.sync("gh");
    const [item] = (await s.list("a")).items;
    return { ...s, ask: { thread: item.thread, item: item.id } };
  }

  it("puts an item where the owner says, in its workspace only, over a restart", async () => {
    const s = await review();
    const told: string[] = [];
    s.daemon.bus.subscribe(triageChangedTopic, (e) => void told.push(e.workspace_id));
    expect(await s.call("PUT", PRIORITY, { ...s.ask, priority: "can_wait" })).toEqual({
      status: 200,
      json: { ...s.ask, priority: "can_wait" },
    });
    await expect.poll(() => told, { timeout: 5000 }).toEqual(["a"]);
    const marked = { priority: "can_wait", by_rules: "blocking_someone" };
    expect((await s.list("a")).items).toMatchObject([marked]);
    expect(existsSync(s.folder("b"))).toBe(false);
    const there = "/workspaces/b/triage/priority";
    expect((await s.call("PUT", there, { ...s.ask, priority: "noise" })).status).toBe(404);

    await s.daemon.stop(0);
    const again = await s.start();
    cleanups.push(() => again.stop(0));
    expect(await again.workspace("a")?.triage.read()).toMatchObject([marked]);
  });

  it("takes it back, and the audit log has ids and codes only", async () => {
    const s = await review();
    await s.call("PUT", PRIORITY, { ...s.ask, priority: "noise" });
    // The same again is no news.
    await s.call("PUT", PRIORITY, { ...s.ask, priority: "noise" });
    const back = await s.call("PUT", PRIORITY, { ...s.ask, priority: null });
    expect(back).toMatchObject({ status: 200, json: { priority: null } });
    expect((await s.list("a")).items[0]).not.toHaveProperty("by_rules");
    expect(readdirSync(s.folder("a"))).toEqual([]);
    const entries = (await s.a.audit.read()).entries.filter(
      (e) => e.action === "triage.priority_set",
    );
    expect(entries.map((e) => [e.actor, e.target, e.data])).toEqual([
      [OWNER, s.ask.item, { priority: "noise", was: "blocking_someone" }],
      [OWNER, s.ask.item, { priority: null, was: "blocking_someone" }],
    ]);
  });

  it("refuses what is gone, what the owner has not seen, and nonsense", async () => {
    const s = await review();
    const put = async (body: object) => {
      const { status, json } = await s.call("PUT", PRIORITY, body);
      return [status, json.error];
    };
    const ask = { ...s.ask, priority: "noise" };
    expect(await put({ ...ask, thread: "gh/none" })).toEqual([404, "unknown_triage_item"]);
    expect(await put({ ...ask, item: "gh/other" })).toEqual([409, "triage_item_changed"]);
    expect(await put({ ...ask, priority: "urgent" })).toEqual([400, "bad_request"]);
    expect(await put(s.ask)).toEqual([400, "bad_request"]);
    expect(await put({ ...ask, more: 1 })).toEqual([400, "bad_request"]);
    expect(existsSync(s.folder("a"))).toBe(false);
  });

  it("goes with the connector it is about", async () => {
    const s = await review();
    await s.call("PUT", PRIORITY, { ...s.ask, priority: "noise" });
    expect(readdirSync(s.folder("a"))).toHaveLength(1);
    await s.a.setConnectorToken("gh", null, OWNER);
    expect(readdirSync(s.folder("a"))).toEqual([]);
  });
});

describe("suggestions", () => {
  const SUGGEST = "/workspaces/a/triage/suggestion";
  const ANSWER =
    "ASK: Kim wants to know if the shed is locked [S1].\nREPLY:\nHi Kim, [your answer].";
  async function asked(model: FakeChatModel, ai?: object) {
    const s = await setup(model, ai);
    await s.paste("a", "Is the shed locked?");
    const [item] = (await s.list("a")).items;
    const ended = () =>
      expect
        .poll(async () => (await s.list("a")).items[0]?.suggestion_run?.running ?? false, {
          timeout: 10_000,
        })
        .toBe(false);
    return { ...s, item, ask: { thread: item.thread, item: item.id }, ended };
  }

  it("gives one with its item, changes nothing else, and tells when it ended", async () => {
    const model = new FakeChatModel(() => ANSWER);
    const s = await asked(model);
    expect(s.item).not.toHaveProperty("suggestion");
    expect(s.item).not.toHaveProperty("suggestion_run");
    const told: string[] = [];
    s.daemon.bus.subscribe(triageChangedTopic, (e) => void told.push(e.workspace_id));
    expect(await s.call("POST", SUGGEST, s.ask)).toEqual({ status: 202, json: { started: true } });
    await s.ended();
    await expect.poll(() => told.length, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
    expect(new Set(told)).toEqual(new Set(["a"]));

    const { suggestion, suggestion_run, ...rest } = (await s.list("a")).items[0];
    expect(rest).toEqual(s.item);
    expect(suggestion_run).toEqual({ running: false, problem: null });
    expect(suggestion).toMatchObject({
      ask: { text: "Kim wants to know if the shed is locked.", sources: [s.ask.item] },
      reply_dropped: false,
    });
    expect(Object.keys(suggestion).sort()).toEqual([
      "ask",
      "generated_at",
      "model",
      "reply",
      "reply_dropped",
    ]);
    expect(model.calls).toHaveLength(1);
    // Nothing was sent, and nothing waits for an approval.
    expect(await s.a.approvals.list()).toEqual([]);

    // It goes with what it was made from.
    await s.a.synced.clear("talk");
    expect(s.a.suggestions.follow(await s.a.triage.read()).size).toBe(0);
  });

  it("can be stopped, and makes one at a time", async () => {
    const s = await asked(new FakeChatModel(() => ({ end: "hang" })));
    expect((await s.call("POST", SUGGEST, s.ask)).status).toBe(202);
    expect(await s.call("POST", SUGGEST, s.ask)).toEqual({
      status: 409,
      json: { error: "suggestion_busy" },
    });
    expect((await s.call("POST", `${SUGGEST}/cancel`, s.ask)).json).toEqual({ cancelled: true });
    await s.ended();
    expect((await s.list("a")).items[0]).not.toHaveProperty("suggestion");
    expect((await s.call("POST", `${SUGGEST}/cancel`, s.ask)).json).toEqual({ cancelled: false });
  });

  it("refuses what is gone, not seen, from another workspace, and nonsense", async () => {
    const model = new FakeChatModel(() => ANSWER);
    const s = await asked(model);
    const post = async (body: object, to = SUGGEST) => {
      const { status, json } = await s.call("POST", to, body);
      return [status, json.error];
    };
    expect(await post({ ...s.ask, thread: "talk/none" })).toEqual([404, "unknown_triage_item"]);
    expect(await post({ ...s.ask, item: "talk/other" })).toEqual([409, "triage_item_changed"]);
    expect(await post(s.ask, "/workspaces/b/triage/suggestion")).toEqual([
      404,
      "unknown_triage_item",
    ]);
    expect(await post({ thread: s.ask.thread })).toEqual([400, "bad_request"]);
    expect(await post({}, `${SUGGEST}/cancel`)).toEqual([400, "bad_request"]);
    expect(model.calls).toEqual([]);
  });

  it("asks no model when AI is off, and the list is still there", async () => {
    const model = new FakeChatModel(() => ANSWER);
    const s = await asked(model, { ai: { enabled: false } });
    const got = await s.call("POST", SUGGEST, s.ask);
    expect(got).toMatchObject({ status: 409, json: { error: "ai_disabled" } });
    expect(model.calls).toEqual([]);
    expect((await s.list("a")).items).toEqual([s.item]);
  });
});

describe("replies", () => {
  const REPLY = "/workspaces/a/triage/reply";
  async function review() {
    const s = await setup();
    await s.a.setConnectorToken("gh", ["fake", "one", "value"].join("-"), OWNER);
    await s.a.sync.sync("gh");
    const [item] = (await s.list("a")).items;
    return { ...s, item, ask: { thread: item.thread, item: item.id, text: "Looks good." } };
  }

  it("puts the owner's text in the inbox of its workspace, and the list tells", async () => {
    const s = await review();
    expect(s.item).toMatchObject({ can_reply: true, reply_request: null });
    const got = await s.call("POST", REPLY, s.ask);
    expect(got).toEqual({ status: 201, json: { request: expect.any(String) } });
    const { request } = got.json;
    const { pending } = (await s.call("GET", "/workspaces/a/approvals")).json;
    // Sending is off unless the config turns it on: it waits, and says so.
    expect(pending).toMatchObject([
      {
        id: request,
        source: "triage",
        summary: "Comment on octo/garden#12:\n\nLooks good.",
        blocked: expect.stringMatching(/turned off/),
      },
    ]);
    expect(s.b.pending()).toEqual([]);
    expect((await s.list("a")).items).toMatchObject([{ reply_request: request }]);
    expect(await s.call("POST", REPLY, s.ask)).toEqual({
      status: 409,
      json: { error: "reply_waiting", request },
    });

    const { entries } = await s.a.audit.read();
    const drafted = entries.filter((e) => e.action === "triage.reply_drafted");
    expect(drafted).toMatchObject([
      { actor: OWNER, target: s.ask.item, refs: { outputs: [`approvals:${request}`] } },
    ]);
    expect(JSON.stringify(drafted)).not.toContain("Looks good");
  });

  it("refuses what is gone, not seen, from another workspace, and nonsense", async () => {
    const s = await review();
    const post = async (body: object, to = REPLY) => {
      const { status, json } = await s.call("POST", to, body);
      return [status, json.error];
    };
    expect(await post({ ...s.ask, thread: "gh/none" })).toEqual([404, "unknown_triage_item"]);
    expect(await post({ ...s.ask, item: "gh/other" })).toEqual([409, "triage_item_changed"]);
    expect(await post(s.ask, "/workspaces/b/triage/reply")).toEqual([404, "unknown_triage_item"]);
    expect(await post({ ...s.ask, text: " " })).toEqual([400, "bad_request"]);
    // Nobody but the connector says where it goes.
    expect(await post({ ...s.ask, target: "octo/other#1" })).toEqual([400, "bad_request"]);
    // What the owner would not see in the inbox.
    expect(await post({ ...s.ask, text: "Hi\u200b" })).toEqual([409, "reply_not_possible"]);
    expect(s.a.pending()).toEqual([]);
  });

  it("cannot answer a paste", async () => {
    const s = await setup();
    await s.paste("a", "Is the shed locked?");
    const [item] = (await s.list("a")).items;
    expect(item).toMatchObject({ can_reply: false, reply_request: null });
    const ask = { thread: item.thread, item: item.id, text: "Yes." };
    const got = await s.call("POST", REPLY, ask);
    expect(got).toMatchObject({ status: 409, json: { error: "reply_not_possible" } });
  });
});

describe("failing checks, from the software pack", () => {
  const RUNS = "/repos/octo/garden/actions/runs";
  const sha = "a".repeat(40);
  const run = (id: number, conclusion: string) => ({
    id,
    name: "test",
    display_title: "Pond filter",
    run_number: id,
    event: "push",
    status: "completed",
    conclusion,
    head_sha: sha,
    head_branch: "topic",
    html_url: `https://github.com/octo/garden/actions/runs/${id}`,
    created_at: NOW,
    updated_at: NOW,
  });
  async function own(packs: string[]) {
    const [pull] = answers["/repos/octo/garden/pulls"] as object[];
    const all = {
      ...answers,
      "/repos/octo/garden/pulls": [{ ...pull, user: person("octo", 1), requested_reviewers: [] }],
      [RUNS]: { total_count: 1, workflow_runs: [run(1, "failure")] },
    };
    const s = await setup(undefined, { packs }, scripted(all));
    await s.a.setConnectorToken("gh", ["fake", "one", "value"].join("-"), OWNER);
    expect(await s.a.sync.sync("gh")).toMatchObject({ outcome: "ok" });
    return s;
  }

  it("lists the owner's pull request with the reason, and what is said about it", async () => {
    const s = await own(["swe"]);
    const { items, total } = await s.list("a");
    expect(total).toBe(1);
    expect(items[0]).toMatchObject({
      title: "Pull request #12: Pond filter",
      priority: "can_wait",
      score: 15,
      reasons: [
        {
          code: "found",
          points: 15,
          provider: "swe.checks",
          text: "Checks failed on your pull request: test",
        },
      ],
      evidence: [{ provider: "github", link: PULL }],
    });
    expect(items[0]).not.toHaveProperty("found");
    await s.paste("a", `Can you look at ${PULL} today?`);
    expect((await s.list("a")).items).toMatchObject([
      { id: items[0].id, priority: "needs_reply", also: [{ sender: { name: "Kim" } }] },
    ]);

    // The owner can put it elsewhere, like any other.
    const ask = { thread: items[0].thread, item: items[0].id, priority: "noise" };
    expect((await s.call("PUT", "/workspaces/a/triage/priority", ask)).status).toBe(200);
    expect((await s.list("a")).items).toMatchObject([{ priority: "noise" }]);
  });

  it("goes with the pack, and is not there without it", async () => {
    const s = await own(["swe"]);
    expect((await s.list("a")).total).toBe(1);
    const told: string[] = [];
    s.daemon.bus.subscribe(triageChangedTopic, (e) => void told.push(e.workspace_id));
    await s.a.packs.disable("swe");
    await expect.poll(() => told, { timeout: 5000 }).toEqual(["a"]);
    expect(await s.list("a")).toEqual({ items: [], total: 0 });

    const without = await own([]);
    expect(await without.list("a")).toEqual({ items: [], total: 0 });
  });
});
