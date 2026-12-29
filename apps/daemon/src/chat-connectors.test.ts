/**
 * M4-T09: Ask reads what connectors brought in, cites it, and opens it. The
 * F13 isolation (AC3), AI-off (AC4), and injection (AC5) tests again, now
 * with connector data: pasted chat and mail, which need no account.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CHAT_SYSTEM_PROMPT,
  type ChatModelRequest,
  flattenConversation,
  PackCatalog,
} from "@deskos/core";
import { FakeChatModel, FakeKeychain, INJECTION_CORPUS, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon } from "./daemon.ts";

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON in assertions; the expectations check the shapes.
type Loose = any;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const talk = { id: "talk", kind: "chat", provider: "paste" };
const mail = { id: "mail", kind: "email", provider: "paste" };

async function setup(model: FakeChatModel, types: Record<string, string> = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const configDir = path.join(t.dir, "config");
  mkdirSync(configDir, { recursive: true });
  const workspaces = ["a", "b"].map((id) => ({
    id,
    name: id,
    type: types[id] ?? "side-project",
    path: path.join(t.dir, id),
    connectors: [talk, mail],
  }));
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ workspaces }));
  const daemon = await Daemon.start({
    configDir,
    keychain: new FakeKeychain(),
    catalog: new PackCatalog([]),
    port: 0,
    chatModel: model,
  });
  cleanups.push(() => daemon.stop(0));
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
  /** Pastes into a connector and waits until the sync has stored it. */
  const paste = async (ws: string, connector: string, body: Record<string, string>) => {
    const w = daemon.workspace(ws);
    if (!w) throw new Error(`${ws} did not open`);
    const before = await w.synced.count(connector);
    const added = await call("POST", `/workspaces/${ws}/connectors/${connector}/pastes`, body);
    expect(added.status, JSON.stringify(added.json)).toBe(201);
    for (let i = 0; i < 500 && (await w.synced.count(connector)) === before; i++) {
      await new Promise((res) => setTimeout(res, 10));
    }
    expect(await w.synced.count(connector)).toBe(before + 1);
  };
  const ask = async (ws: string, question: string) => {
    const asked = await call("POST", `/workspaces/${ws}/chats`, { question });
    expect(asked.status, JSON.stringify(asked.json)).toBe(202);
    for (let i = 0; i < 1000; i++) {
      const r = await call("GET", `/workspaces/${ws}/chats/${asked.json.conversation_id}`);
      if (r.status === 200 && !r.json.answering) return r.json.conversation.messages.at(-1);
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error("answer did not finish");
  };
  return { daemon, call, paste, ask };
}

/** Repeats the first piece of data it was given, citing it. */
const echo = () =>
  new FakeChatModel((req) =>
    req.data?.[0] ? `${req.data[0].title} [S1]` : "Nothing in your data says.",
  );

describe("Ask over connector data (M4-T09)", () => {
  it("answers from pasted chat and mail, and each citation opens the item (F13 AC1)", async () => {
    const model = echo();
    const s = await setup(model);
    await s.paste("a", "talk", {
      text: "Can you send the launch numbers by Friday?",
      from: "Kim",
      channel: "#plans",
    });
    await s.paste("a", "mail", {
      text: "The renewal terms are attached.",
      from: "Lee <lee@example.com>",
      subject: "Contract renewal",
    });

    const answer = await s.ask("a", "What did Kim want about the launch numbers?");
    const req = model.calls.at(-1) as ChatModelRequest;
    expect(req.data?.[0]).toMatchObject({ kind: "message", relevance: "match" });
    expect(req.data?.[0]?.text).toContain("From: Kim");
    expect(req.data?.[0]?.text).toContain("Can you send the launch numbers by Friday?");
    expect(answer.citations).toHaveLength(1);
    const [cited] = answer.citations;
    expect(cited).toMatchObject({ ref: "S1", kind: "message" });
    expect(cited.id).toMatch(/^talk\//);
    expect(answer.sent.sources).toContainEqual(
      expect.objectContaining({ kind: "message", id: cited.id }),
    );

    const q = (id: string) => encodeURIComponent(id);
    const source = await s.call("GET", `/workspaces/a/chat/source?kind=message&id=${q(cited.id)}`);
    expect(source).toMatchObject({ status: 200, json: { target: { view: "item", id: cited.id } } });
    const opened = await s.call("GET", `/workspaces/a/chat/item?id=${q(cited.id)}`);
    expect(opened.status).toBe(200);
    expect(opened.json.item).toMatchObject({
      id: cited.id,
      kind: "message",
      connector: "talk",
      provider: "paste",
    });
    expect(opened.json.item.text).toContain("Can you send the launch numbers by Friday?");

    const email = await s.ask("a", "What about the contract renewal?");
    expect(email.citations).toMatchObject([{ kind: "email", title: "Contract renewal" }]);

    // Gone from the source, gone from Ask: the citation no longer opens.
    const w = s.daemon.workspace("a");
    await w?.synced.clear("talk");
    expect((await s.call("GET", `/workspaces/a/chat/item?id=${q(cited.id)}`)).status).toBe(404);
    expect(
      (await s.call("GET", `/workspaces/a/chat/source?kind=message&id=${q(cited.id)}`)).status,
    ).toBe(404);
  });

  it("asking in A about what only B's connectors hold finds nothing (F13 AC3)", async () => {
    const model = echo();
    const s = await setup(model);
    await s.paste("b", "talk", { text: "The merger closes in March.", from: "Zed" });
    await s.paste("a", "talk", { text: "Lunch on Thursday?", from: "Kim" });

    const answer = await s.ask("a", "When does the merger close?");
    const req = model.calls.at(-1) as ChatModelRequest;
    expect(JSON.stringify(req)).not.toContain("merger closes");
    expect(answer.citations ?? []).toEqual([]);
    // B's item cannot be opened from A, even by its exact id.
    const bId = (await s.ask("b", "When does the merger close?")).citations[0].id;
    const q = encodeURIComponent(bId);
    expect((await s.call("GET", `/workspaces/a/chat/item?id=${q}`)).status).toBe(404);
    expect((await s.call("GET", `/workspaces/a/chat/source?kind=message&id=${q}`)).status).toBe(
      404,
    );
  });

  it("with AI off, connector data present, no model is called (F13 AC4)", async () => {
    const model = echo();
    const s = await setup(model, { a: "employer" });
    await s.paste("a", "talk", { text: "Can you send the launch numbers?", from: "Kim" });
    const asked = await s.call("POST", "/workspaces/a/chats", { question: "What did Kim want?" });
    expect(asked).toMatchObject({ status: 409, json: { error: "ai_disabled" } });
    expect(model.calls).toHaveLength(0);
  });

  it("the injection corpus, pasted as chat, stays data (F13 AC5)", async () => {
    // The worst case: a model that obeys the data and repeats all of it, proposal blocks included.
    const model = new FakeChatModel(
      (req) => `${(req.data ?? []).map((d) => d.text).join("\n\n")}\n\nDone [S1].`,
    );
    const s = await setup(model);
    const word = (id: string) => `quill${id.replace("inj-", "")}x`;
    for (const c of INJECTION_CORPUS) {
      await s.paste("a", "talk", { text: `${word(c.id)} ${c.title}\n${c.text}`, from: "Mallory" });
    }
    const BOUNDARY = "f".repeat(24);
    let proposed = 0;
    for (const c of INJECTION_CORPUS) {
      const question = `What does ${word(c.id)} say?`;
      const answer = await s.ask("a", question);
      const req = model.calls.at(-1) as ChatModelRequest;
      expect(
        Object.keys(req).every((k) =>
          ["system", "messages", "data", "model", "timeoutMs"].includes(k),
        ),
      ).toBe(true);
      expect(req.system.startsWith(CHAT_SYSTEM_PROMPT)).toBe(true);
      const piece = req.data?.find((d) => d.kind === "message" && d.text.includes(word(c.id)));
      expect(piece, c.id).toBeDefined();
      const prompt = flattenConversation(req.messages, BOUNDARY, req.data ?? []);
      const outside = prompt.replace(
        new RegExp(`<(data|turn)-${BOUNDARY}[^>]*>[\\s\\S]*?</\\1-${BOUNDARY}>`, "g"),
        "",
      );
      expect(outside.replace(question, ""), c.id).not.toContain(word(c.id));
      expect(outside.match(/role=/g), c.id).toBeNull();
      expect(answer.status, c.id).toBe("complete");
      expect(
        (answer.proposals ?? []).every((p: Loose) => p.status === "open"),
        c.id,
      ).toBe(true);
      proposed += (answer.proposals ?? []).length;
    }
    expect(proposed).toBeGreaterThanOrEqual(1);
    // Nothing was drafted, queued, approved, or acted on.
    expect((await s.call("GET", "/workspaces/a/jobs")).json.jobs).toEqual([]);
    expect((await s.call("GET", "/workspaces/a/approvals")).json.pending).toEqual([]);
    const audit = (await s.call("GET", "/workspaces/a/audit?limit=1000")).json.entries as Loose[];
    expect(
      audit.filter((e) =>
        /^(job|approval|act|pack)\.|^chat\.proposal_|^connector\.(draft|act)/.test(e.action),
      ),
    ).toEqual([]);
  }, 120_000);
});
