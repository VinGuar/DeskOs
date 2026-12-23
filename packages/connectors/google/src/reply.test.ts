import { MAX_REPLY_CHARS } from "@deskos/connector-mail";
import {
  type ActRequest,
  ApprovalGate,
  AuditLog,
  type ConnectorConfigInput,
  ConnectorHost,
} from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { GoogleClient } from "./client.ts";
import { FakeGmail } from "./fake-gmail.ts";
import { GmailConnector } from "./gmail.ts";

const signal = new AbortController().signal;
const TEXT = "Yes, noon works.\n\nSee you";
const TO = ["ann@example.com"];
const request = (change: Partial<ActRequest> = {}): ActRequest => ({
  type: "reply",
  target: "m1",
  params: { text: TEXT },
  ...change,
});

function mail(headers: Record<string, string> = {}, text = "Lunch at noon?\nOr later") {
  const all = {
    From: '"Ann" <ann@example.com>',
    To: "me@example.com, bob@example.com",
    Subject: "Lunch",
    "Message-ID": "<one@example.com>",
    ...headers,
  };
  return {
    threadId: "t1",
    payload: {
      mimeType: "text/plain",
      headers: Object.entries(all).map(([name, value]) => ({ name, value })),
      body: { data: Buffer.from(text).toString("base64url") },
    },
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function setup(opts: { writes?: boolean; answer?: () => Response | Promise<Response> } = {}) {
  const google = new FakeGmail();
  google.add({ id: "m1", ...mail() });
  const clock = new FakeClock();
  const tries: { url: string; init: RequestInit }[] = [];
  const client = new GoogleClient({
    token: async () => "t",
    clock,
    writes: opts.writes ?? true,
    fetch: async (url, init) => {
      if (init.method === "POST") {
        tries.push({ url, init });
        if (opts.answer) return opts.answer();
      }
      return google.fetch(url, init);
    },
  });
  const connector = new GmailConnector({ id: "mail", client, clock });
  const draft = (req = request()) => connector.draft(req, signal);
  const act = (req = request({ params: { text: TEXT, to: TO } })) =>
    connector.act(req, {} as never, signal);
  return { google, clock, tries, connector, draft, act };
}

describe("drafting a reply", () => {
  it("shows who gets it, what it answers, and the whole text, and sends nothing", async () => {
    const { draft, tries } = setup();
    expect(await draft()).toEqual({
      type: "reply",
      target: "m1",
      preview: `Reply by email\nTo: ann@example.com (Ann)\nFrom: me@example.com\nSubject: Re: Lunch\nAnswers: "Lunch at noon? Or later"\n\nYour reply:\n\n${TEXT}`,
      params: { text: TEXT, to: TO },
    });
    expect(tries).toEqual([]);
  });

  it("points out when answers go to somebody else than the sender", async () => {
    const { google, draft } = setup();
    google.add({ id: "m2", ...mail({ "Reply-To": "Ann <ann@evil.example>, x@evil.example" }) });
    const { preview, params } = await draft(request({ target: "m2" }));
    expect(preview).toContain("To: ann@evil.example (Ann), x@evil.example\nCareful: the message");
    expect(preview).toContain("came from ann@example.com (Ann), but");
    expect(params.to).toEqual(["ann@evil.example", "x@evil.example"]);
    google.add({ id: "m3", ...mail({ "Reply-To": "ANN@example.com" }) });
    expect((await draft(request({ target: "m3" }))).preview).not.toContain("Careful");
  });

  it("keeps a subject that is a reply already, and quotes only the beginning, on one line", async () => {
    const { google, draft } = setup();
    const text = `a\n\nYour reply:\n\n${"b".repeat(5000)}`;
    google.add({ id: "m2", ...mail({ Subject: "RE: Lunch" }, text) });
    const lines = (await draft(request({ target: "m2" }))).preview.split("\n");
    expect(lines[3]).toBe("Subject: RE: Lunch");
    expect(lines[4]).toMatch(/^Answers: "a Your reply: b+\.\.\."$/);
    expect(lines[4]?.length).toBeLessThan(330);
    expect(lines.slice(5).join("\n")).toBe(`\nYour reply:\n\n${TEXT}`);
  });

  it.each<[string, Partial<ActRequest>, RegExp]>([
    ["another type", { type: "forward" }, /only be of type reply/],
    ["an address as target", { target: "ann@example.com" }, /id of the message/],
    ["no text", { params: { to: TO } }, /a text and nothing else/],
    ["something extra", { params: { text: "a", to: TO, bcc: "x@y.z" } }, /nothing else/],
    ["blank text", { params: { text: " \n", to: TO } }, /empty/],
    ["a long text", { params: { text: "a".repeat(MAX_REPLY_CHARS + 1), to: TO } }, /longer than/],
    ["a direction override", { params: { text: "a\u202eb", to: TO } }, /hidden characters/],
    ["other addresses", { params: { text: "a", to: ["x@evil.example"] } }, /than approved/],
    ["a message that is not there", { target: "m9" }, /no longer there/],
    ["junk", { target: "spam" }, /no longer there/],
    ["the trash", { target: "trash" }, /no longer there/],
    ["the owner's own message", { target: "own" }, /not one you received/],
    ["a message from nobody", { target: "nobody" }, /no address/],
    ["a strange address", { target: "strange" }, /such characters/],
    ["a crowd", { target: "crowd" }, /more than 10 addresses/],
  ])("refuses %s, for a draft and for an act", async (_name, change, reason) => {
    const { google, draft, act, tries } = setup();
    google.add({ id: "spam", ...mail(), labelIds: ["SPAM"] });
    google.add({ id: "trash", ...mail(), labelIds: ["TRASH"] });
    google.add({ id: "own", ...mail(), labelIds: ["SENT"] });
    google.add({ id: "nobody", ...mail({ From: "Ann" }) });
    google.add({ id: "strange", ...mail({ From: "<\u00e4nn@example.com>" }) });
    const crowd = Array.from({ length: 11 }, (_, i) => `p${i}@example.com`).join(", ");
    google.add({ id: "crowd", ...mail({ "Reply-To": crowd }) });
    const req = request({ params: { text: TEXT, to: TO }, ...change });
    await expect(draft(req)).rejects.toThrow(reason);
    await expect(act(req)).rejects.toMatchObject({
      message: expect.stringMatching(reason),
      uncertain: false,
    });
    expect(tries).toEqual([]);
  });

  it("takes an id Gmail calls invalid for a message that is not there, and nothing else", async () => {
    const { google, draft } = setup();
    google.refuse.set("m1", () => Response.json({ error: {} }, { status: 400 }));
    await expect(draft()).rejects.toThrow(/no longer there/);
    google.refuse.set("m1", () => Response.json({ error: {} }, { status: 500 }));
    await expect(draft()).rejects.toThrow(/Google answered 500/);
  });
});

describe("sending a reply", () => {
  async function hosted(config: ConnectorConfigInput) {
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
    const draft = await host.draft("mail", {
      type: "reply",
      target: "m1",
      params: { text: TEXT },
    });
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

  it("sends exactly what was approved, in its thread, once", async () => {
    const { host, approval, google, tries } = await hosted({
      capabilities: ["read", "draft", "act"],
      act_types: ["reply"],
    });
    expect(tries).toEqual([]);
    expect(await host.act(approval)).toEqual({ ref: "message:sent-1" });
    await expect(host.act(approval)).rejects.toThrow();
    expect(tries).toHaveLength(1);
    expect(tries[0]?.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    expect(tries[0]?.init.redirect).toBe("manual");
    expect(google.posts).toEqual([{ raw: expect.any(String), threadId: "t1" }]);
    const sent = Buffer.from(String(google.posts[0]?.raw), "base64url").toString();
    const [head = "", body = ""] = sent.split("\r\n\r\n");
    expect(head.split("\r\n")).toEqual(
      expect.arrayContaining([
        "From: me@example.com",
        "To: ann@example.com",
        "Subject: Re: Lunch",
        "In-Reply-To: <one@example.com>",
        "References: <one@example.com>",
      ]),
    );
    expect(head).not.toMatch(/bob|^b?cc:/im);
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

  it("sends nothing when the approval names nobody, or the message is gone by now", async () => {
    const { act, google, tries } = setup();
    await expect(act(request())).rejects.toThrow(/does not say who/);
    google.delete("m1");
    await expect(act()).rejects.toThrow(/no longer there/);
    expect(tries).toEqual([]);
  });

  it("counts as done when only the answer is unreadable", async () => {
    expect(await setup({ answer: () => new Response("<html>") }).act()).toEqual({});
    const broken = () =>
      new Response(new ReadableStream({ start: (c) => c.error(new Error("cut off")) }));
    expect(await setup({ answer: broken }).act()).toEqual({});
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["a lost connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a 5xx", () => new Response("", { status: 503 })],
    ["another good status", () => new Response("", { status: 202 })],
  ])("says that it may have been sent after %s, and never tries twice", async (_name, answer) => {
    const { act, tries } = setup({ answer });
    await expect(act()).rejects.toMatchObject({
      message: expect.stringMatching(/may have been sent anyway/),
      uncertain: true,
    });
    expect(tries).toHaveLength(1);
  });

  it.each<[number, object]>([
    [400, { status: "error", message: expect.stringMatching(/^Google answered 400 for/) }],
    [401, { status: "unauthorized" }],
    [302, { message: expect.stringMatching(/^Google answered 302 for/) }],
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
