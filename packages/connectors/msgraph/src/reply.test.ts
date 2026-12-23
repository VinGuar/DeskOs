import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ActRequest,
  ApprovalGate,
  AuditLog,
  type ConnectorConfigInput,
  ConnectorHost,
} from "@deskos/core";
import { FakeClock } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { GraphClient } from "./client.ts";
import { FakeOutlook } from "./fake-outlook.ts";
import { OutlookConnector } from "./outlook.ts";

const signal = new AbortController().signal;
const TEXT = "Yes, noon works.\n\nSee you";
const TO = ["ann@example.com"];
const person = (address: string, name = "") => ({ emailAddress: { address, name } });
const ANN = person("ann@example.com", "Ann");
const MAIL = {
  from: ANN,
  toRecipients: [person("me@example.com"), person("bob@example.com")],
  subject: "Lunch",
  internetMessageId: "<two@example.com>",
  internetMessageHeaders: [{ name: "References", value: "<one@example.com>" }],
  body: { contentType: "text", content: "Lunch at noon?\nOr later" },
};
const request = (change: Partial<ActRequest> = {}): ActRequest => ({
  type: "reply",
  target: "m1",
  params: { text: TEXT },
  ...change,
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function setup(opts: { writes?: boolean; answer?: () => Response | Promise<Response> } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "deskos-outlook-reply-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const outlook = new FakeOutlook();
  outlook.add({ id: "m1", ...MAIL });
  const clock = new FakeClock();
  const tries: { url: string; init: RequestInit }[] = [];
  const client = new GraphClient({
    token: async () => "t",
    clock,
    writes: opts.writes ?? true,
    fetch: async (url, init) => {
      if (init.method === "POST") {
        tries.push({ url, init });
        if (opts.answer) return opts.answer();
      }
      return outlook.fetch(url, init);
    },
  });
  const connector = new OutlookConnector({ id: "mail", client, stateDir: dir, clock });
  const draft = (req = request()) => connector.draft(req, signal);
  const act = (req = request({ params: { text: TEXT, to: TO } })) =>
    connector.act(req, {} as never, signal);
  return { dir, outlook, clock, tries, connector, draft, act };
}

describe("drafting a reply in Outlook", () => {
  it("shows who gets it, what it answers, and the whole text, and sends nothing", async () => {
    const { draft, tries } = setup({ writes: false });
    expect(await draft()).toEqual({
      type: "reply",
      target: "m1",
      preview: `Reply by email\nTo: ann@example.com (Ann)\nSubject: Re: Lunch\nAnswers: "Lunch at noon? Or later"\n\nYour reply:\n\n${TEXT}`,
      params: { text: TEXT, to: TO },
    });
    expect(tries).toEqual([]);
  });

  it("points out when answers go to somebody else than the sender", async () => {
    const { outlook, draft } = setup();
    outlook.add({ id: "m2", ...MAIL, replyTo: [person("x@evil.example")] });
    const { preview, params } = await draft(request({ target: "m2" }));
    expect(preview).toContain("To: x@evil.example\nCareful: the message came from ann@example.com");
    expect(params.to).toEqual(["x@evil.example"]);
  });

  it.each<[string, Partial<ActRequest>, RegExp]>([
    ["another type", { type: "forward" }, /Outlook drafts can only be of type reply/],
    ["an address as target", { target: "ann@example.com" }, /id of the message/],
    ["a path as target", { target: "../m1" }, /id of the message/],
    ["something extra", { params: { text: "a", to: TO, bcc: "x@y.z" } }, /nothing else/],
    ["blank text", { params: { text: " \n", to: TO } }, /empty/],
    ["a direction override", { params: { text: "a\u202eb", to: TO } }, /hidden characters/],
    ["other addresses", { params: { text: "a", to: ["x@evil.example"] } }, /than approved/],
    ["a message that is not there", { target: "m9" }, /no longer there/],
    ["junk", { target: "junk" }, /no longer there/],
    ["deleted mail", { target: "trash" }, /no longer there/],
    ["an unsent draft", { target: "unsent" }, /no longer there/],
    ["the owner's own message", { target: "own" }, /not one you received/],
    ["a message from nobody", { target: "nobody" }, /no address/],
    ["an address inside Exchange only", { target: "inside" }, /such characters|no address/],
  ])("refuses %s, for a draft and for an act", async (_name, change, reason) => {
    const { outlook, draft, act, tries } = setup();
    outlook.add({ id: "junk", ...MAIL, folder: "junkemail" });
    outlook.add({ id: "trash", ...MAIL, folder: "deleteditems" });
    outlook.add({ id: "unsent", ...MAIL, isDraft: true });
    outlook.add({ id: "own", ...MAIL, folder: "sentitems" });
    outlook.add({ id: "nobody", ...MAIL, from: null });
    outlook.add({ id: "inside", ...MAIL, from: person("/O=EXAMPLE/OU=X/CN=ANN") });
    const req = request({ params: { text: TEXT, to: TO }, ...change });
    await expect(draft(req)).rejects.toThrow(reason);
    await expect(act(req)).rejects.toMatchObject({
      message: expect.stringMatching(reason),
      uncertain: false,
    });
    expect(tries).toEqual([]);
  });

  it("takes an id Microsoft calls malformed for a message that is not there, and nothing else", async () => {
    const { outlook, draft } = setup();
    outlook.refuse.set("m1", () => Response.json({ error: {} }, { status: 400 }));
    await expect(draft()).rejects.toThrow(/no longer there/);
    outlook.refuse.set("m1", () => Response.json({ error: {} }, { status: 500 }));
    await expect(draft()).rejects.toThrow(/Microsoft answered 500/);
  });
});

describe("sending a reply from Outlook", () => {
  async function hosted(config: ConnectorConfigInput) {
    const s = setup();
    const base = { workspaceId: "w", clock: s.clock, internalDir: s.dir };
    const audit = new AuditLog(base);
    const approvals = new ApprovalGate({ ...base, audit });
    cleanups.push(() => approvals.close());
    await approvals.start();
    const inbox = approvals.claimInbox();
    const host = new ConnectorHost({ ...base, audit, approvals });
    await host.add(s.connector, config);
    const draft = await host.draft("mail", request());
    const pending = await approvals.submit({
      title: "Reply",
      summary: draft.preview,
      action: host.actionSpec("mail", draft),
      requested_by: { type: "user", id: "owner" },
      source: "test",
    });
    const approval = await inbox.approve(pending.id, { by: { type: "user", id: "owner" } });
    return { ...s, host, approval };
  }

  it("sends exactly what was approved, as an answer, once", async () => {
    const { host, approval, outlook, tries } = await hosted({
      capabilities: ["read", "draft", "act"],
      act_types: ["reply"],
    });
    expect(tries).toEqual([]);
    expect(await host.act(approval)).toEqual({});
    await expect(host.act(approval)).rejects.toThrow();
    expect(tries).toHaveLength(1);
    expect(tries[0]?.url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    expect(tries[0]?.init.redirect).toBe("manual");
    expect(new Headers(tries[0]?.init.headers).get("content-type")).toBe("text/plain");
    expect(outlook.posts).toEqual([expect.stringMatching(/^[A-Za-z0-9+/]+=*$/)]);
    const sent = Buffer.from(outlook.posts[0] ?? "", "base64").toString();
    const [head = "", body = ""] = sent.split("\r\n\r\n");
    expect(head.split("\r\n")).toEqual([
      "To: ann@example.com",
      "Subject: Re: Lunch",
      expect.stringMatching(/^Date: /),
      "In-Reply-To: <two@example.com>",
      "References: <one@example.com>",
      " <two@example.com>",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
    ]);
    expect(Buffer.from(body, "base64").toString()).toBe(TEXT.replaceAll("\n", "\r\n"));
  });

  it("is off by default, even with an approval", async () => {
    const { host, approval, tries } = await hosted({});
    await expect(host.act(approval)).rejects.toMatchObject({ reason: "not_enabled" });
    expect(tries).toEqual([]);
  });

  it("sends nothing through a client that was not made to write", async () => {
    const { act, tries } = setup({ writes: false });
    await expect(act()).rejects.toThrow(/turned off/);
    expect(tries).toEqual([]);
  });

  it("sends nothing when the approval names nobody, or the message was thrown away by now", async () => {
    const { act, outlook, tries } = setup();
    await expect(act(request())).rejects.toThrow(/does not say who/);
    outlook.move("m1", "deleteditems");
    await expect(act()).rejects.toThrow(/no longer there/);
    expect(tries).toEqual([]);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["a lost connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a 5xx", () => new Response("", { status: 500 })],
    [
      "a 503 that says when",
      () => new Response("", { status: 503, headers: { "retry-after": "9" } }),
    ],
    ["another good status", () => new Response("", { status: 200 })],
  ])("says that it may have been sent after %s, and never tries twice", async (_name, answer) => {
    const { act, tries } = setup({ answer });
    await expect(act()).rejects.toMatchObject({
      message: expect.stringMatching(/may have been sent anyway/),
      uncertain: true,
    });
    expect(tries).toHaveLength(1);
  });

  it.each<[number, object]>([
    [400, { status: "error", message: expect.stringMatching(/^Microsoft answered 400 for/) }],
    [401, { status: "unauthorized" }],
    [302, { message: expect.stringMatching(/^Microsoft answered 302 for/) }],
  ])("knows that a message refused with %i was not sent", async (status, failure) => {
    const { act, tries } = setup({ answer: () => new Response("", { status }) });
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
