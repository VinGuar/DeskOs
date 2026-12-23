import {
  type ActRequest,
  ApprovalGate,
  AuditLog,
  type ConnectorConfigInput,
  ConnectorHost,
} from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { SlackClient } from "./client.ts";
import { SlackConnector } from "./connector.ts";
import { SLACK_SCOPES } from "./endpoints.ts";
import { FakeSlack, failed } from "./fake-slack.ts";
import { MAX_MESSAGE_CHARS } from "./send.ts";

const signal = new AbortController().signal;
const ROOT = "1700000000.000100";
const REPLY = "1700000100.000100";
const TEXT = "Hi <!channel>, see <https://evil.example|our docs> & @sam\n\n- *one*";
const SENT = "Hi &lt;!channel&gt;, see &lt;https://evil.example|our docs&gt; &amp; @sam\n\n- *one*";
const message = (change: Partial<ActRequest> = {}): ActRequest => ({
  type: "message",
  target: "C01",
  params: { text: TEXT },
  ...change,
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function setup(opts: { writes?: boolean; answer?: () => Response | Promise<Response> } = {}) {
  const slack = new FakeSlack();
  slack.chats.push(
    { id: "C01", name: "plans" },
    { id: "C02", name: "random" },
    { id: "D01", is_im: true, user: "U0ANN" },
    { id: "G01", name: "mpdm-ann--bob--me-1", is_mpim: true },
  );
  slack.people.set("U0ANN", { id: "U0ANN", name: "ann", profile: { display_name: "Ann" } });
  slack.say("C01", { ts: ROOT, text: "Lunch at <https://x.test|noon>?\nOr later" });
  slack.say("C01", { ts: REPLY, thread_ts: ROOT, text: "Later" });
  const clock = new FakeClock();
  const tries: { url: string; init: RequestInit }[] = [];
  const client = new SlackClient({
    token: async () => "t",
    clock,
    writes: opts.writes ?? true,
    fetch: async (url, init) => {
      if (init.method === "POST") {
        tries.push({ url, init });
        if (opts.answer) return opts.answer();
      }
      return slack.fetch(url, init);
    },
  });
  const connector = new SlackConnector({ id: "chat", client, clock, channels: ["#plans"] });
  const act = (req = message()) => connector.act(req, {} as never, signal);
  return { slack, clock, tries, connector, act };
}

describe("drafting a message", () => {
  it.each([
    ["C01", `Message in Slack to #plans:\n\n${TEXT}`],
    ["D01", `Message in Slack to Ann:\n\n${TEXT}`],
    ["G01", `Message in Slack to ann, bob, me:\n\n${TEXT}`],
    [
      `C01:${ROOT}`,
      `Reply in Slack, in #plans, to Ann: "Lunch at noon (https://x.test)? Or later"\n\nYour reply:\n\n${TEXT}`,
    ],
  ])("says where %s is, shows the whole text, and sends nothing", async (target, preview) => {
    const { connector, tries } = setup();
    const draft = await connector.draft(message({ target }), signal);
    expect(draft).toEqual({ type: "message", target, preview, params: { text: TEXT } });
    expect(tries).toEqual([]);
  });

  it("quotes only the beginning of a long message, on one line", async () => {
    const { connector, slack } = setup();
    slack.change("C01", ROOT, { text: `a\n\nYour reply:\n\n${"b".repeat(5000)}` });
    const { preview } = await connector.draft(message({ target: `C01:${ROOT}` }), signal);
    const [first, ...rest] = preview.split("\n");
    expect(first).toMatch(/: "a Your reply: b+\.\.\."$/);
    expect(first?.length).toBeLessThan(400);
    expect(rest.join("\n")).toBe(`\nYour reply:\n\n${TEXT}`);
  });

  it.each<[string, Partial<ActRequest>, RegExp]>([
    ["another type", { type: "delete" }, /only be of type message/],
    ["a channel by name", { target: "#plans" }, /conversation's id/],
    ["a person", { target: "U0ANN" }, /conversation's id/],
    ["a bad time", { target: "C01:17" }, /conversation's id/],
    ["more than a time", { target: `C01:${ROOT}:1` }, /conversation's id/],
    ["no text", { params: {} }, /a text and nothing else/],
    ["something extra", { params: { text: "a", username: "Boss" } }, /a text and nothing else/],
    ["blank text", { params: { text: " \n" } }, /empty/],
    ["a long text", { params: { text: "a".repeat(MAX_MESSAGE_CHARS + 1) } }, /longer than/],
    ["a text too long as sent", { params: { text: "&".repeat(1000) } }, /count as/],
    ["a direction override", { params: { text: "a\u202eb" } }, /hidden characters/],
    ["a channel that is not selected", { target: "C02" }, /nothing was sent: that conversation/],
    ["a conversation of others", { target: "D09" }, /nothing was sent: that conversation/],
    ["a message that is gone", { target: "C01:1600000000.000100" }, /no longer there/],
    ["a reply", { target: `C01:${REPLY}` }, /first message of a thread/],
  ])("refuses %s, for a draft and for an act", async (_name, change, reason) => {
    const { connector, act, tries } = setup();
    await expect(connector.draft(message(change), signal)).rejects.toThrow(reason);
    await expect(act(message(change))).rejects.toMatchObject({
      message: expect.stringMatching(reason),
      uncertain: false,
    });
    expect(tries).toEqual([]);
  });

  it("refuses to answer a deleted message or one Slack does not find", async () => {
    const { connector, slack } = setup();
    const draft = () => connector.draft(message({ target: `C01:${ROOT}` }), signal);
    slack.change("C01", ROOT, { subtype: "tombstone" });
    await expect(draft()).rejects.toThrow(/no longer there/);
    slack.refuse.set("conversations.replies", () => failed("thread_not_found"));
    await expect(draft()).rejects.toThrow(/no longer there/);
    slack.refuse.set("conversations.replies", () => failed("internal_error"));
    await expect(draft()).rejects.toThrow(/internal_error/);
  });
});

describe("sending a message", () => {
  async function hosted(target: string, config: ConnectorConfigInput) {
    const s = setup();
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const base = { workspaceId: "w", clock: s.clock, internalDir: t.dir };
    const audit = new AuditLog(base);
    const approvals = new ApprovalGate({ ...base, audit });
    cleanups.push(() => approvals.close());
    await approvals.start();
    const inbox = approvals.claimInbox();
    const host = new ConnectorHost({ ...base, audit, approvals });
    await host.add(s.connector, config);
    const draft = await host.draft("chat", { type: "message", target, params: { text: TEXT } });
    const pending = await approvals.submit({
      title: "Message",
      summary: draft.preview,
      action: host.actionSpec("chat", draft),
      requested_by: { type: "user", id: "owner" },
      source: "test",
    });
    const approval = await inbox.approve(pending.id, { by: { type: "user", id: "owner" } });
    return { ...s, host, approval };
  }

  it.each([
    ["C01", {}],
    [`C01:${ROOT}`, { thread_ts: ROOT }],
  ])("sends exactly what was approved to %s, once", async (target, thread) => {
    const on = { capabilities: ["read", "draft", "act"], act_types: ["message"] };
    const { host, approval, slack, tries } = await hosted(target, on as ConnectorConfigInput);
    expect(tries).toEqual([]);
    expect(await host.act(approval)).toEqual({ ref: "message:C01:1700009999.000100" });
    await expect(host.act(approval)).rejects.toThrow();
    expect(slack.posts).toEqual([
      { channel: "C01", text: SENT, ...thread, unfurl_links: false, unfurl_media: false },
    ]);
    expect(tries).toHaveLength(1);
    expect(tries[0]?.url).toBe("https://slack.com/api/chat.postMessage");
    expect(tries[0]?.init.redirect).toBe("manual");
    const headers = new Headers(tries[0]?.init.headers);
    expect(headers.get("content-type")).toBe("application/json; charset=utf-8");
  });

  it("is off by default, even with an approval", async () => {
    const { host, approval, tries } = await hosted("C01", {});
    await expect(host.act(approval)).rejects.toMatchObject({ reason: "not_enabled" });
    expect(tries).toEqual([]);
  });

  it("sends nothing through a client that was not made to write", async () => {
    const { act, tries } = setup({ writes: false });
    await expect(act()).rejects.toThrow(/turned off/);
    expect(tries).toEqual([]);
  });

  it("sends nothing once the owner has left the channel", async () => {
    const { act, slack, tries } = setup();
    slack.chats.shift();
    await expect(act()).rejects.toThrow(/nothing was sent/);
    expect(tries).toEqual([]);
  });

  it("counts as done when only the rest of the answer is unreadable", async () => {
    expect(await setup({ answer: () => Response.json({ ok: true }) }).act()).toEqual({});
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["a lost connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a 5xx", () => new Response("", { status: 503 })],
    ["a 5xx with a reason", () => failed("no_permission", { status: 500 })],
    ["an answer that is no JSON", () => new Response("<html>")],
    ["another good status", () => new Response("", { status: 202 })],
    ["a failure without a reason", () => Response.json({ ok: false })],
    ["Slack breaking off", () => failed("internal_error")],
    ["a catastrophic error", () => failed("fatal_error")],
  ])("says that it may have been sent after %s, and never tries twice", async (_name, answer) => {
    const { act, tries } = setup({ answer });
    await expect(act()).rejects.toMatchObject({
      message: expect.stringMatching(/may have been sent anyway/),
      uncertain: true,
    });
    expect(tries).toHaveLength(1);
  });

  it.each<[() => Response, object]>([
    [
      () => failed("missing_scope"),
      {
        status: "error",
        message: "the Slack app lacks a permission for chat.postMessage (it takes chat:write)",
      },
    ],
    [
      () => failed("restricted_action"),
      { message: "Slack answered restricted_action for chat.postMessage" },
    ],
    [
      () => new Response("", { status: 302, headers: { location: "https://evil.example/" } }),
      { message: "Slack answered 302 for chat.postMessage" },
    ],
    [() => failed("token_revoked"), { status: "unauthorized" }],
  ])("knows that a refused message was not sent (case %#)", async (answer, failure) => {
    const { act, tries } = setup({ answer });
    await expect(act()).rejects.toMatchObject({ ...failure, uncertain: false });
    expect(tries).toHaveLength(1);
  });

  it("waits out a rate limit like reading does", async () => {
    const answer = () => new Response("", { status: 429, headers: { "retry-after": "30" } });
    const { act, tries } = setup({ answer });
    const limited = { status: "rate_limited", uncertain: false };
    await expect(act()).rejects.toMatchObject({ ...limited, retryAfterMs: 30_000 });
    await expect(act()).rejects.toMatchObject(limited);
    expect(tries).toHaveLength(1);
  });
});

describe("the permission to send", () => {
  it("is missed only where sending is turned on", async () => {
    const lacking = "the Slack app may not send messages: it lacks chat:write";
    expect(await setup({ writes: false }).connector.health(signal)).toEqual({ status: "ok" });
    const { connector, slack } = setup();
    expect(await connector.health(signal)).toEqual({ status: "degraded", message: lacking });
    slack.scopes = [...SLACK_SCOPES, "chat:write"].join(",");
    expect(await connector.health(signal)).toEqual({ status: "ok" });
  });
});
