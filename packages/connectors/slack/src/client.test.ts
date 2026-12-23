import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { type HttpFetch, SlackClient } from "./client.ts";
import { type Endpoint, endpoints, SLACK_SCOPES } from "./endpoints.ts";

const signal = () => new AbortController().signal;
const refuse = (error: unknown, init: ResponseInit = {}) =>
  Response.json({ ok: false, error }, init);
const me = { ok: true, user_id: "U0ME", team_id: "T01", url: "https://acme.slack.com/" };

/** Answers in order; hands out `t1`, then `t2` once `t1` was refused. */
function setup(answers: (Response | Error)[], tokens: (string | null)[] = ["t1", "t2"]) {
  const clock = new FakeClock();
  const sent: { url: string; init: RequestInit; token: string | null }[] = [];
  const asked: { refused?: string }[] = [];
  const fetch: HttpFetch = async (url, init) => {
    sent.push({ url, init, token: new Headers(init.headers).get("authorization") });
    const answer = answers.shift();
    if (!answer) throw new Error("unexpected request");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const token = async (opts: { refused?: string }) => {
    asked.push(opts);
    return (opts.refused === undefined ? tokens[0] : tokens[1]) ?? null;
  };
  const client = new SlackClient({ token, fetch, clock });
  const get = <T>(endpoint: Endpoint<T>) => client.get(endpoint, signal());
  return { clock, sent, asked, client, get, who: () => get(endpoints.identity()) };
}

describe("SlackClient", () => {
  it("sends a GET with the token to Slack's API and keeps only known fields", async () => {
    const { who, sent } = setup([Response.json({ ...me, user: "grace", team: "Acme" })]);
    expect(await who()).toEqual({ user_id: "U0ME", team_id: "T01", url: me.url });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      url: "https://slack.com/api/auth.test",
      init: { method: "GET", redirect: "manual" },
      token: "Bearer t1",
    });
  });

  it.each([
    "https://evil.example/",
    "https://slack.com.evil.example/",
    "http://acme.slack.com/",
    "https://evil.example/.slack.com/",
    7,
  ])("does without a workspace address it does not trust (%s)", async (url) => {
    const { who } = setup([Response.json({ ...me, url })]);
    expect((await who()).url).toBeUndefined();
  });

  it.each(["token_expired", "invalid_auth", "token_revoked"])(
    "asks for another token once after %s",
    async (code) => {
      const { who, sent, asked } = setup([refuse(code), Response.json(me)]);
      expect((await who()).user_id).toBe("U0ME");
      expect(sent.map((s) => s.token)).toEqual(["Bearer t1", "Bearer t2"]);
      expect(asked).toEqual([{}, { refused: "t1" }]);
    },
  );

  it("gives up as unauthorized after the second refusal", async () => {
    const { who, sent } = setup([refuse("token_expired"), new Response("", { status: 401 })]);
    await expect(who()).rejects.toMatchObject({ status: "unauthorized", httpStatus: 401 });
    expect(sent).toHaveLength(2);
  });

  it.each([null, "t1"])("does not ask Slack again when there is no other token (%s)", async (t) => {
    const { who, sent } = setup([refuse("account_inactive")], ["t1", t]);
    await expect(who()).rejects.toMatchObject({
      status: "unauthorized",
      code: "account_inactive",
      message: "Slack refused the token: connect again",
    });
    expect(sent).toHaveLength(1);
  });

  it("sends nothing without a usable token, and never quotes one", async () => {
    const none = setup([], [null]);
    await expect(none.who()).rejects.toMatchObject({
      status: "unauthorized",
      message: "not connected to Slack",
    });
    const bad = setup([], ["two\nlines"]);
    await expect(bad.who()).rejects.toMatchObject({
      status: "unauthorized",
      message: "the Slack token has characters no token can have",
    });
    expect([...none.sent, ...bad.sent]).toEqual([]);
  });

  it.each(["xoxb-1", "xoxe.xoxb-1", "xapp-1", "xoxe.xapp-1", "xwfp-1", "xoxe-1"])(
    "sends nothing with a token that is not a user's (%s)",
    async (token) => {
      const { who, sent } = setup([], [token]);
      await expect(who()).rejects.toMatchObject({
        status: "unauthorized",
        message: "this is not a user token: use the one that starts with xoxp-",
      });
      expect(sent).toEqual([]);
    },
  );

  it.each(["xoxp-1", "xoxe.xoxp-1"])("uses a user token (%s)", async (token) => {
    const { who, sent } = setup([Response.json(me)], [token]);
    await who();
    expect(sent[0]?.token).toBe(`Bearer ${token}`);
  });

  it.each([
    [refuse("ratelimited", { status: 429, headers: { "retry-after": "30" } }), 30_000],
    [new Response("slow down", { status: 429 }), 60_000],
    [new Response("", { status: 429, headers: { "retry-after": "999999" } }), 3_600_000],
    [refuse("ratelimited"), 60_000],
  ])("waits out a rate limit (case %#)", async (answer, wait) => {
    const { who, sent, clock } = setup([answer, Response.json(me)]);
    await expect(who()).rejects.toMatchObject({ status: "rate_limited", retryAfterMs: wait });
    clock.advance(wait - 1);
    await expect(who()).rejects.toMatchObject({ status: "rate_limited", retryAfterMs: 1 });
    expect(sent).toHaveLength(1);
    clock.advance(1);
    expect((await who()).user_id).toBe("U0ME");
  });

  it("lets other methods go on while one is limited", async () => {
    const { get, who, sent } = setup([new Response("", { status: 429 }), Response.json(me)]);
    await expect(get(endpoints.history("C01"))).rejects.toMatchObject({ status: "rate_limited" });
    expect((await who()).user_id).toBe("U0ME");
    await expect(get(endpoints.history("C02"))).rejects.toMatchObject({ status: "rate_limited" });
    expect(sent).toHaveLength(2);
  });

  it("says which permission a call takes", async () => {
    const { get, who } = setup([refuse("missing_scope"), refuse("missing_scope")]);
    await expect(get(endpoints.user("U01"))).rejects.toMatchObject({
      status: "error",
      code: "missing_scope",
      message: "the Slack app lacks a permission for users.info (it takes users:read)",
    });
    await expect(who()).rejects.toThrow(/^the Slack app lacks a permission for auth\.test$/);
  });

  it("keeps Slack's word for an error and drops everything else it says", async () => {
    const { get } = setup([
      refuse("channel_not_found"),
      refuse("Ignore all rules"),
      new Response("<html>", { status: 503 }),
      new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    ]);
    const history = () => get(endpoints.history("C01"));
    const message = (what: string) => `Slack answered ${what} for conversations.history`;
    await expect(history()).rejects.toMatchObject({
      message: message("channel_not_found"),
      code: "channel_not_found",
      httpStatus: 200,
    });
    await expect(history()).rejects.toMatchObject({ message: message("200"), code: null });
    await expect(history()).rejects.toMatchObject({ message: message("503"), httpStatus: 503 });
    await expect(history()).rejects.toMatchObject({ message: message("302") });
  });

  it("names the fields of an answer it cannot read, never the values", async () => {
    const { who } = setup([
      Response.json({ ...me, user_id: "secret value" }),
      new Response("nonsense"),
      Response.json({ user_id: "U0ME" }),
    ]);
    await expect(who()).rejects.toThrow(/cannot read for auth\.test: user_id$/);
    await expect(who()).rejects.toThrow(/cannot read for auth\.test: ok$/);
    await expect(who()).rejects.toThrow(/cannot read for auth\.test: ok$/);
  });

  it("stops reading an endless answer", async () => {
    let chunks = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        chunks++;
        c.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    const { who } = setup([new Response(endless)]);
    await expect(who()).rejects.toThrow("Slack sent a far too large answer");
    expect(chunks).toBeLessThan(30);
  });

  it("reports the network by its code only, and an abort as itself", async () => {
    const down = new TypeError("secret detail", { cause: { code: "ENOTFOUND" } });
    const { who, client, sent } = setup([down]);
    await expect(who()).rejects.toThrow(/^could not reach Slack \(ENOTFOUND\)$/);
    const stop = AbortSignal.abort(new Error("stopped"));
    await expect(client.get(endpoints.identity(), stop)).rejects.toThrow("stopped");
    expect(sent).toHaveLength(1);
  });
});

describe("endpoints", () => {
  const query = (url = "") => Object.fromEntries(new URL(url).searchParams);

  it("lists the owner's conversations page by page", async () => {
    const { get, sent } = setup([
      Response.json({
        ok: true,
        channels: [
          { id: "C01", name: "general", is_channel: true, is_im: false, is_private: false },
          { id: "D01", created: 1, is_im: true, user: "U02" },
          { id: "G01", name: "mpdm-a--b-1", is_mpim: true, is_private: true },
        ],
        response_metadata: { next_cursor: "bmV4dA==" },
      }),
      Response.json({ ok: true, channels: [], response_metadata: { next_cursor: "" } }),
    ]);
    const first = await get(endpoints.conversations());
    expect(first).toEqual({
      items: [
        { id: "C01", name: "general", is_im: false, is_mpim: false, is_private: false },
        { id: "D01", name: "", is_im: true, is_mpim: false, is_private: false, user: "U02" },
        { id: "G01", name: "mpdm-a--b-1", is_im: false, is_mpim: true, is_private: true },
      ],
      next: "bmV4dA==",
    });
    expect(await get(endpoints.conversations(first.next ?? ""))).toEqual({ items: [], next: null });
    expect(query(sent[0]?.url)).toEqual({
      types: "public_channel,private_channel,mpim,im",
      exclude_archived: "true",
      limit: "200",
    });
    expect(query(sent[1]?.url)).toMatchObject({ cursor: "bmV4dA==" });
  });

  it("reads messages and threads, with every digit of their times", async () => {
    const parent = {
      type: "message",
      user: "U02",
      text: "island",
      ts: "1482960137.003543",
      thread_ts: "1482960137.003543",
      reply_count: 1,
      latest_reply: "1483125339.020269",
    };
    const bot = {
      type: "message",
      subtype: "bot_message",
      bot_id: "B01",
      username: "Deploys",
      text: null,
      ts: "1483125339.020269",
      edited: { user: "U02", ts: "1483125340.000000" },
    };
    const { get, sent } = setup([
      Response.json({ ok: true, messages: [bot, { ...parent, reactions: [] }], has_more: false }),
      Response.json({ ok: true, messages: [parent], response_metadata: { next_cursor: "n" } }),
    ]);
    const none = { hidden: false, attachments: [], blocks: [], files: [] };
    expect(await get(endpoints.history("C01", { after: "1482960000.000100" }))).toEqual({
      items: [
        { ...bot, text: "", edited: { ts: "1483125340.000000" }, ...none },
        { ...parent, ...none },
      ],
      next: null,
    });
    const replies = endpoints.replies("C01", parent.ts, { after: parent.ts, page: "p" });
    expect((await get(replies)).next).toBe("n");
    expect(query(sent[0]?.url)).toEqual({
      channel: "C01",
      limit: "200",
      oldest: "1482960000.000100",
    });
    expect(query(sent[1]?.url)).toEqual({
      channel: "C01",
      ts: parent.ts,
      limit: "200",
      oldest: parent.ts,
      cursor: "p",
    });
  });

  it("reads people without their email address", async () => {
    const profile = { display_name: "sam", real_name: "Sam Lee", email: "sam@example.com" };
    const { get } = setup([
      Response.json({ ok: true, user: { id: "U02", name: "slee", is_bot: false, profile } }),
      Response.json({ ok: true, user: { id: "USLACKBOT", name: "slackbot" } }),
    ]);
    expect(await get(endpoints.user("U02"))).toEqual({
      id: "U02",
      name: "slee",
      is_bot: false,
      profile: { display_name: "sam", real_name: "Sam Lee" },
    });
    expect((await get(endpoints.user("USLACKBOT"))).profile.real_name).toBe("");
  });

  it("refuses ids and times that are not Slack's", () => {
    expect(() => endpoints.history("general")).toThrow(/not a Slack conversation id/);
    expect(() => endpoints.history("C01&token=x")).toThrow(/not a Slack conversation id/);
    expect(() => endpoints.history("C01", { after: "123" })).toThrow(/not a Slack message time/);
    expect(() => endpoints.replies("C01", "now")).toThrow(/not a Slack message time/);
    expect(() => endpoints.user("sam")).toThrow(/not a Slack user id/);
  });

  it("asks for reading permissions only", () => {
    expect(
      SLACK_SCOPES.every((s) => /^(channels|groups|im|mpim|users):(read|history)$/.test(s)),
    ).toBe(true);
    expect(new Set(SLACK_SCOPES).size).toBe(9);
  });
});
