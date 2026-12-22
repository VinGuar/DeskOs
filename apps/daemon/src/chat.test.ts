/** M2b-T01: Ask over a real daemon: AI switch, streaming, workspace scope, delete. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type AgentEvent, type AgentRunner, PackCatalog } from "@deskos/core";
import { FakeChatModel, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Daemon, readDaemonConfig } from "./daemon.ts";
import { WS_PROTOCOL, WS_TOKEN_PREFIX } from "./security.ts";

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON in assertions; the expectations check the shapes.
type Loose = any;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function writeConfig(dir: string) {
  const configDir = path.join(dir, "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({
      workspaces: [
        { id: "a", name: "Side", type: "side-project", path: path.join(dir, "a") },
        { id: "b", name: "Home", type: "personal", path: path.join(dir, "b") },
        { id: "job", name: "Day job", type: "employer", path: path.join(dir, "job") },
        {
          id: "job-ai",
          name: "Day job with AI",
          type: "employer",
          path: path.join(dir, "job-ai"),
          ai: { enabled: true, chat_model: "sonnet" },
        },
      ],
    }),
  );
  return configDir;
}

/** Never the real CLI: a job here finishes at once with no changes. */
const quietRunner: AgentRunner = {
  run: () =>
    (async function* () {
      yield {
        kind: "finished",
        at: new Date(0).toISOString(),
        outcome: "success",
        subtype: "success",
        session_id: "s",
        cost_usd: 0,
        tokens: null,
        turns: 1,
        exit_code: 0,
        result: "Nothing to do.",
        errors: [],
      } as AgentEvent;
    })(),
};

async function start(configDir: string, model: FakeChatModel, keychain: FakeKeychain) {
  const daemon = await Daemon.start({
    configDir,
    keychain,
    catalog: new PackCatalog([]),
    port: 0,
    chatModel: model,
    agentRunner: quietRunner,
  });
  let stopped = false;
  cleanups.push(() => (stopped ? undefined : daemon.stop(0)));
  const call = async (method: string, p: string, body?: unknown) => {
    const headers: Record<string, string> = { authorization: `Bearer ${daemon.token}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${daemon.url}/api${p}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as Loose };
  };
  const settled = async (ws: string, id: string) => {
    for (let i = 0; i < 500; i++) {
      const r = await call("GET", `/workspaces/${ws}/chats/${id}`);
      if (r.status === 200 && !r.json.answering) return r.json.conversation;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error("answer did not finish");
  };
  const stop = async () => {
    stopped = true;
    await daemon.stop(0);
  };
  return { daemon, call, settled, stop };
}

async function setup(model = new FakeChatModel(), seed: Record<string, string> = {}) {
  const keychain = new FakeKeychain();
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const configDir = writeConfig(t.dir);
  // Notes written before start: the daemon indexes the vault when it opens a workspace.
  for (const [rel, text] of Object.entries(seed)) {
    mkdirSync(path.dirname(path.join(t.dir, rel)), { recursive: true });
    writeFileSync(path.join(t.dir, rel), text);
  }
  return { ...(await start(configDir, model, keychain)), model, configDir, root: t.dir, keychain };
}

function subscribe(daemon: Daemon, workspaceId: string): Promise<{ frames: Loose[] }> {
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`, [
    WS_PROTOCOL,
    `${WS_TOKEN_PREFIX}${daemon.token}`,
  ]);
  const frames: Loose[] = [];
  return new Promise((resolve, reject) => {
    ws.on("message", (data) => {
      const frame = JSON.parse(String(data));
      if (frame.type === "subscribed") resolve({ frames });
      else frames.push(frame);
    });
    ws.once("open", () => {
      cleanups.push(() => ws.close());
      ws.send(JSON.stringify({ type: "subscribe", workspace_id: workspaceId, topics: ["chat.*"] }));
    });
    ws.once("error", reject);
  });
}

describe("Ask API: AI switch (F13 AC4)", () => {
  it("is off by default for an employer workspace: says why and calls no model", async () => {
    const { call, model } = await setup();
    const status = await call("GET", "/workspaces/job/chat");
    expect(status.json).toMatchObject({
      enabled: false,
      reason: expect.stringMatching(/AI is off/),
    });
    const asked = await call("POST", "/workspaces/job/chats", { question: "What is due?" });
    expect(asked.status).toBe(409);
    expect(asked.json).toMatchObject({
      error: "ai_disabled",
      detail: expect.stringMatching(/AI is off/),
    });
    expect(model.calls).toHaveLength(0);
    expect((await call("GET", "/workspaces/job/chats")).json.conversations).toEqual([]);
    const audit = await call("GET", "/workspaces/job/audit?action=chat.refused");
    expect(audit.json.entries).toHaveLength(1);
  });

  it("works in an employer workspace once the owner turns AI on, with its own model", async () => {
    const { call, settled, model } = await setup();
    expect((await call("GET", "/workspaces/job-ai/chat")).json).toMatchObject({
      enabled: true,
      model: "sonnet",
      to: "Fake model",
    });
    const asked = await call("POST", "/workspaces/job-ai/chats", { question: "Hi" });
    expect(asked.status).toBe(202);
    await settled("job-ai", asked.json.conversation_id);
    expect(model.calls[0]?.model).toBe("sonnet");
  });

  it("is on by default elsewhere, with the fast model", async () => {
    const { call } = await setup();
    expect((await call("GET", "/workspaces/a/chat")).json).toMatchObject({
      enabled: true,
      model: "haiku",
    });
  });

  it("an employer workspace with AI off starts no agent job either", async () => {
    const { call } = await setup();
    const job = { title: "T", instructions: "Do it", provider: "core.scratch" };
    const refused = await call("POST", "/workspaces/job/jobs", job);
    expect(refused).toMatchObject({ status: 409, json: { error: "ai_disabled" } });
    expect((await call("GET", "/workspaces/job/jobs")).json.jobs).toEqual([]);
    expect((await call("POST", "/workspaces/job-ai/jobs", job)).status).toBe(201);
  });

  it("rejects a bad ai block in config.json", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const write = (ai: unknown) =>
      writeFileSync(
        path.join(t.dir, "config.json"),
        JSON.stringify({
          workspaces: [{ id: "x", name: "X", type: "personal", path: path.join(t.dir, "x"), ai }],
        }),
      );
    write({ enabled: "yes" });
    await expect(readDaemonConfig(t.dir)).rejects.toThrow();
    write({ enabled: true, tools: ["Bash"] });
    await expect(readDaemonConfig(t.dir)).rejects.toThrow();
  });
});

describe("Ask API: conversations", () => {
  it("asks, streams the answer to this workspace only, and saves both messages", async () => {
    const { call, settled, daemon } = await setup();
    const a = await subscribe(daemon, "a");
    const b = await subscribe(daemon, "b");
    const asked = await call("POST", "/workspaces/a/chats", { question: "Plan my afternoon" });
    expect(asked.status).toBe(202);
    expect(asked.json).toMatchObject({
      conversation_id: expect.any(String),
      answer_id: expect.any(String),
      question: { role: "user", content: "Plan my afternoon" },
    });
    const c = await settled("a", asked.json.conversation_id);
    expect(c.messages.map((m: Loose) => [m.role, m.status])).toEqual([
      ["user", "complete"],
      ["assistant", "complete"],
    ]);
    expect(c.messages[1]).toMatchObject({
      id: asked.json.answer_id,
      content: "You asked: Plan my afternoon",
      sent: { to: "Fake model", model: "haiku", history: 0 },
    });
    // Wait for the closing event, then compare what streamed with what was saved.
    for (let i = 0; i < 200 && !a.frames.some((f) => f.event?.payload?.role === "assistant"); i++) {
      await new Promise((res) => setTimeout(res, 10));
    }
    const streamed = a.frames
      .filter((f) => f.event?.topic === "chat.delta")
      .map((f) => f.event.payload.text)
      .join("");
    expect(streamed).toBe(c.messages[1].content);
    expect(b.frames).toEqual([]);

    const list = await call("GET", "/workspaces/a/chats");
    expect(list.json.conversations).toMatchObject([
      { id: c.id, title: "Plan my afternoon", messages: 2 },
    ]);
  });

  it("continues a conversation with history", async () => {
    const { call, settled, model } = await setup();
    const first = await call("POST", "/workspaces/a/chats", { question: "one" });
    const id = first.json.conversation_id;
    await settled("a", id);
    const second = await call("POST", `/workspaces/a/chats/${id}/messages`, { question: "two" });
    expect(second.status).toBe(202);
    const c = await settled("a", id);
    expect(c.messages).toHaveLength(4);
    expect(model.calls[1]?.messages.map((m) => m.content)).toEqual([
      "one",
      "You asked: one",
      "two",
    ]);
  });

  it("answers one at a time, can stop, and refuses bad input", async () => {
    const model = new FakeChatModel().enqueue({ deltas: ["Work"], end: "hang" });
    const { call, settled, daemon } = await setup(model);
    const a = await subscribe(daemon, "a");
    const asked = await call("POST", "/workspaces/a/chats", { question: "long one" });
    const id = asked.json.conversation_id;
    expect((await call("GET", `/workspaces/a/chats/${id}`)).json.answering).toBe(true);
    // Cancel only after the first piece streamed, or a slow machine cancels an empty answer.
    for (let i = 0; i < 1000 && !a.frames.some((f) => f.event?.topic === "chat.delta"); i++) {
      await new Promise((res) => setTimeout(res, 10));
    }
    const busy = await call("POST", `/workspaces/a/chats/${id}/messages`, { question: "again" });
    expect(busy).toMatchObject({ status: 409, json: { error: "chat_busy" } });
    expect((await call("POST", `/workspaces/a/chats/${id}/cancel`, {})).json).toEqual({
      cancelled: true,
    });
    const c = await settled("a", id);
    expect(c.messages[1]).toMatchObject({ status: "cancelled", content: "Work" });

    expect((await call("POST", "/workspaces/a/chats", { question: "  " })).status).toBe(400);
    expect(
      (await call("POST", "/workspaces/a/chats", { question: "q", tools: ["x"] })).status,
    ).toBe(400);
    expect((await call("POST", "/workspaces/a/chats", { question: "x".repeat(9000) })).status).toBe(
      400,
    );
    expect((await call("GET", "/workspaces/a/chats/..%2Fx")).status).toBe(404);
    expect((await call("GET", "/workspaces/a/chats/nope")).json).toEqual({
      error: "unknown_conversation",
    });
    expect(
      (await call("POST", "/workspaces/a/chats/nope/messages", { question: "q" })).status,
    ).toBe(404);
    expect((await call("POST", "/workspaces/a/chats/nope/cancel", {})).status).toBe(404);
    expect((await call("GET", "/workspaces/zzz/chats")).status).toBe(404);
  });

  it("needs the token", async () => {
    const { daemon } = await setup();
    const res = await fetch(`${daemon.url}/api/workspaces/a/chats`);
    expect(res.status).toBe(401);
  });
});

describe("Ask API: workspace scope (F13 AC3)", () => {
  it("another workspace cannot read, continue, stop, or delete a conversation", async () => {
    const { call, settled, model } = await setup();
    const asked = await call("POST", "/workspaces/a/chats", { question: "secret launch plan" });
    const id = asked.json.conversation_id;
    await settled("a", id);
    expect((await call("GET", `/workspaces/b/chats/${id}`)).status).toBe(404);
    expect((await call("GET", "/workspaces/b/chats")).json.conversations).toEqual([]);
    expect(
      (await call("POST", `/workspaces/b/chats/${id}/messages`, { question: "q" })).status,
    ).toBe(404);
    expect((await call("POST", `/workspaces/b/chats/${id}/cancel`, {})).status).toBe(404);
    expect((await call("DELETE", `/workspaces/b/chats/${id}`)).status).toBe(404);
    expect((await call("GET", `/workspaces/a/chats/${id}`)).status).toBe(200);
    // B's own question never carries A's conversation.
    const other = await call("POST", "/workspaces/b/chats", { question: "what plans?" });
    await settled("b", other.json.conversation_id);
    expect(JSON.stringify(model.calls[1])).not.toContain("secret launch plan");
  });
});

describe("Ask API: context and citations (F13 AC1, AC3)", () => {
  /** Cites the first piece of data when there is a match, otherwise says nothing was found. */
  const grounded = () =>
    new FakeChatModel((req) =>
      req.data?.some((d) => d.relevance === "match")
        ? `From your notes: ${req.data[0]?.text.split("\n").at(-1)} [S1]`
        : "Nothing relevant was found in this workspace.",
    );

  it("answers from this workspace's notes with a citation that opens the original", async () => {
    const model = grounded();
    const { call, settled } = await setup(model, {
      "a/Plans/falcon.md": "# Falcon launch\n\nLaunch day is March 3.\n",
      "a/Garden.md": "# Garden\n\nTomatoes.\n",
    });
    const asked = await call("POST", "/workspaces/a/chats", {
      question: "When is the Falcon launch?",
    });
    const c = await settled("a", asked.json.conversation_id);
    const answer = c.messages[1];
    expect(answer.content).toBe("From your notes: Launch day is March 3. [S1]");
    expect(answer.citations).toEqual([
      { ref: "S1", kind: "note", id: "Plans/falcon.md", title: "Falcon launch" },
    ]);
    expect(answer.sent.sources[0]).toMatchObject({
      ref: "S1",
      kind: "note",
      id: "Plans/falcon.md",
    });
    const target = await call("GET", "/workspaces/a/chat/source?kind=note&id=Plans%2Ffalcon.md");
    expect(target).toMatchObject({
      status: 200,
      json: { target: { view: "note", title: "Falcon launch" } },
    });
    // Another workspace cannot open it, and a bad lookup is refused.
    expect(
      (await call("GET", "/workspaces/b/chat/source?kind=note&id=Plans%2Ffalcon.md")).status,
    ).toBe(404);
    expect((await call("GET", "/workspaces/a/chat/source?kind=note")).status).toBe(400);
    expect((await call("GET", "/workspaces/a/chat/source?kind=nope&id=x")).status).toBe(404);
  });

  it("asking in B about content only in A finds nothing and sends none of A's data (AC3)", async () => {
    const model = grounded();
    const { call, settled } = await setup(model, {
      "a/Plans/falcon.md": "# Falcon launch\n\nLaunch day is March 3.\n",
      "b/Garden.md": "# Garden\n\nTomatoes.\n",
    });
    // A job in A mentioning the same subject.
    const job = await call("POST", "/workspaces/a/jobs", {
      title: "Falcon press kit",
      instructions: "Draft the falcon press kit",
      provider: "core.scratch",
    });
    expect(job.status).toBe(201);
    const asked = await call("POST", "/workspaces/b/chats", {
      question: "When is the Falcon launch?",
    });
    const c = await settled("b", asked.json.conversation_id);
    expect(c.messages[1].content).toBe("Nothing relevant was found in this workspace.");
    expect(c.messages[1].citations).toEqual([]);
    const sentToModel = JSON.stringify(model.calls.at(-1));
    // The question itself names Falcon; nothing of A's comes with it.
    expect(sentToModel).not.toContain("March 3");
    expect(sentToModel).not.toContain("press kit");
    expect(sentToModel).not.toContain("Plans/falcon.md");
    expect(model.calls.at(-1)?.data?.some((d) => d.relevance === "match")).toBe(false);
  });

  it("gives a planning question the open work items and recent jobs", async () => {
    const model = grounded();
    const { call, settled } = await setup(model, {
      "a/Work/slides.md":
        "---\nid: wi-1\ntype: work-item\ntitle: Prepare slides\nstatus: open\ndue: 2026-01-02\ncreated_at: 2026-01-01T00:00:00Z\nupdated_at: 2026-01-01T00:00:00Z\n---\nTen slides.\n",
    });
    await call("POST", "/workspaces/a/jobs", {
      title: "Weekly report",
      instructions: "Write it",
      provider: "core.scratch",
    });
    const asked = await call("POST", "/workspaces/a/chats", { question: "Plan my afternoon" });
    await settled("a", asked.json.conversation_id);
    const data = model.calls.at(-1)?.data ?? [];
    expect(data.map((d) => [d.kind, d.title, d.relevance])).toEqual([
      ["work-item", "Prepare slides", "recent"],
      ["job", "Weekly report", "recent"],
    ]);
  });
});

describe("Ask API: delete (F13 AC7)", () => {
  it("removes the file and the conversation never comes back after a restart", async () => {
    const first = await setup();
    const keep = await first.call("POST", "/workspaces/a/chats", { question: "keep me" });
    const gone = await first.call("POST", "/workspaces/a/chats", { question: "delete me" });
    await first.settled("a", keep.json.conversation_id);
    await first.settled("a", gone.json.conversation_id);
    const file = path.join(
      first.root,
      "a",
      ".deskos",
      "chats",
      `${gone.json.conversation_id}.json`,
    );
    expect(existsSync(file)).toBe(true);
    expect(
      (await first.call("DELETE", `/workspaces/a/chats/${gone.json.conversation_id}`)).json,
    ).toEqual({
      deleted: true,
    });
    expect(existsSync(file)).toBe(false);
    expect(
      (await first.call("DELETE", `/workspaces/a/chats/${gone.json.conversation_id}`)).status,
    ).toBe(404);
    await first.stop();

    const second = await start(first.configDir, new FakeChatModel(), first.keychain);
    const list = await second.call("GET", "/workspaces/a/chats");
    expect(list.json.conversations.map((c: Loose) => c.title)).toEqual(["keep me"]);
    expect(
      (await second.call("GET", `/workspaces/a/chats/${gone.json.conversation_id}`)).status,
    ).toBe(404);
  });

  it("stopping the daemon stops a running answer and saves it as cancelled", async () => {
    const model = new FakeChatModel().enqueue({ deltas: ["Half"], end: "hang" });
    const first = await setup(model);
    const events = await subscribe(first.daemon, "a");
    const asked = await first.call("POST", "/workspaces/a/chats", { question: "slow" });
    for (let i = 0; i < 500 && !events.frames.some((f) => f.event?.topic === "chat.delta"); i++) {
      await new Promise((res) => setTimeout(res, 10));
    }
    await first.stop();
    const second = await start(first.configDir, new FakeChatModel(), first.keychain);
    const c = await second.settled("a", asked.json.conversation_id);
    expect(c.messages[1]).toMatchObject({ status: "cancelled", content: "Half" });
  });
});

describe("Note view for citations (M2b-T04)", () => {
  const workItem =
    "---\nid: wi-1\ntype: work-item\ntitle: Prepare slides\nstatus: open\ncreated_at: 2026-01-01T00:00:00Z\nupdated_at: 2026-01-01T00:00:00Z\n---\nTen slides.\n";

  it("reads an indexed note by path and a work item by id, in its own workspace only", async () => {
    const { call } = await setup(new FakeChatModel(), {
      "a/Plans/falcon.md": "# Falcon launch\n\nLaunch day is March 3.\n",
      "a/Work/slides.md": workItem,
    });
    const byPath = await call("GET", "/workspaces/a/notes/one?path=Plans%2Ffalcon.md");
    expect(byPath.status).toBe(200);
    expect(byPath.json.note).toMatchObject({
      path: "Plans/falcon.md",
      title: "Falcon launch",
      body: expect.stringContaining("Launch day is March 3."),
      truncated: false,
    });
    const byId = await call("GET", "/workspaces/a/notes/one?id=wi-1");
    expect(byId.json.note).toMatchObject({
      path: "Work/slides.md",
      id: "wi-1",
      type: "work-item",
      title: "Prepare slides",
      fields: { status: "open" },
    });
    expect(byId.json.note.body.trim()).toBe("Ten slides.");
    // Another workspace cannot read it.
    expect((await call("GET", "/workspaces/b/notes/one?path=Plans%2Ffalcon.md")).status).toBe(404);
    expect((await call("GET", "/workspaces/b/notes/one?id=wi-1")).status).toBe(404);
  });

  it("reads only notes in the index, never other files under the folder", async () => {
    const { call, root } = await setup(new FakeChatModel(), {
      "a/Plans/falcon.md": "# Falcon launch\n",
      "a/notes.txt": "not a note",
    });
    // Conversations live under .deskos; they are not notes.
    const asked = await call("POST", "/workspaces/a/chats", { question: "hello" });
    const id = asked.json.conversation_id as string;
    expect(existsSync(path.join(root, "a", ".deskos", "chats", `${id}.json`))).toBe(true);
    for (const p of [
      `.deskos/chats/${id}.json`,
      "notes.txt",
      "../b/anything.md",
      "Plans/missing.md",
      "/etc/passwd",
    ]) {
      const r = await call("GET", `/workspaces/a/notes/one?path=${encodeURIComponent(p)}`);
      expect(r.status, p).toBe(404);
      expect(r.json).toEqual({ error: "unknown_note" });
    }
  });

  it("refuses a lookup with neither or both keys", async () => {
    const { call } = await setup();
    expect((await call("GET", "/workspaces/a/notes/one")).status).toBe(400);
    expect((await call("GET", "/workspaces/a/notes/one?path=a.md&id=x")).status).toBe(400);
    expect((await call("GET", "/workspaces/nope/notes/one?id=x")).status).toBe(404);
  });
});
