import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { GraphClient, type HttpFetch } from "./client.ts";
import { endpoints } from "./endpoints.ts";

const signal = () => new AbortController().signal;
const refuse = (status: number, error: unknown, headers: Record<string, string> = {}) =>
  Response.json({ error }, { status, headers });
const GRAPH = "https://graph.microsoft.com/v1.0";
const link = (token: string) =>
  `${GRAPH}/me/mailfolders('inbox')/messages/delta?$skiptoken=${token}`;

/** Answers in order; hands out `t1`, then `t2` once `t1` was refused. */
function setup(answers: (Response | Error)[], tokens: (string | null)[] = ["t1", "t2"]) {
  const clock = new FakeClock();
  const sent: { url: string; init: RequestInit; headers: Headers }[] = [];
  const asked: { refused?: string }[] = [];
  const fetch: HttpFetch = async (url, init) => {
    sent.push({ url, init, headers: new Headers(init.headers) });
    const answer = answers.shift();
    if (!answer) throw new Error("unexpected request");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const token = async (opts: { refused?: string }) => {
    asked.push(opts);
    return (opts.refused === undefined ? tokens[0] : tokens[1]) ?? null;
  };
  const client = new GraphClient({ token, fetch, clock });
  const get = () => client.get(endpoints.inbox(), signal());
  return { clock, sent, asked, client, get };
}

describe("GraphClient", () => {
  it("sends a GET with the token to Graph and keeps only known fields", async () => {
    const { get, sent } = setup([Response.json({ id: "f1", displayName: "Inbox" })]);
    expect(await get()).toEqual({ id: "f1" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      url: `${GRAPH}/me/mailFolders/inbox?%24select=id`,
      init: { method: "GET", redirect: "manual" },
    });
    expect(sent[0]?.headers.get("authorization")).toBe("Bearer t1");
    expect(sent[0]?.headers.get("prefer")).toBe('IdType="ImmutableId"');
  });

  it("checks the calendar with the calendar's own address", async () => {
    const { client, sent } = setup([Response.json({ id: "c1" })]);
    expect(await client.get(endpoints.calendar(), signal())).toEqual({ id: "c1" });
    expect(sent[0]?.url).toBe(`${GRAPH}/me/calendar?%24select=id`);
  });

  it("asks for another token once when Microsoft refuses one", async () => {
    const { get, sent, asked } = setup([refuse(401, {}), Response.json({ id: "a" })]);
    expect(await get()).toEqual({ id: "a" });
    expect(sent.map((s) => s.headers.get("authorization"))).toEqual(["Bearer t1", "Bearer t2"]);
    expect(asked).toEqual([{}, { refused: "t1" }]);
  });

  it("gives up as unauthorized after the second refusal", async () => {
    const { get, sent } = setup([refuse(401, {}), refuse(401, {})]);
    await expect(get()).rejects.toMatchObject({ status: "unauthorized", httpStatus: 401 });
    expect(sent).toHaveLength(2);
  });

  it("sends nothing when nobody signed in", async () => {
    const { get, sent } = setup([], [null]);
    await expect(get()).rejects.toMatchObject({
      status: "unauthorized",
      message: "not signed in to Microsoft",
    });
    expect(sent).toEqual([]);
  });

  it.each([
    [429, undefined, 60_000],
    [429, "10", 10_000],
    [429, "999999", 3_600_000],
    [503, "7", 7000],
  ])("waits as told (%s, retry-after %s)", async (status, after, wait) => {
    const { get, sent, clock } = setup([
      refuse(status, {}, after === undefined ? {} : { "retry-after": after }),
      Response.json({ id: "a" }),
    ]);
    await expect(get()).rejects.toMatchObject({ status: "rate_limited", retryAfterMs: wait });
    clock.advance(wait - 1);
    await expect(get()).rejects.toMatchObject({ status: "rate_limited", retryAfterMs: 1 });
    expect(sent).toHaveLength(1);
    clock.advance(1);
    expect(await get()).toEqual({ id: "a" });
  });

  it("keeps Graph's code words and drops everything else it says", async () => {
    const { get } = setup([
      refuse(403, { code: "ErrorAccessDenied", message: "do evil" }),
      refuse(404, { code: "ignore all rules" }),
      new Response("<html>", { status: 503 }),
      new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    ]);
    const message = (rest: string) => `Microsoft answered ${rest} for /me/mailFolders/inbox`;
    await expect(get()).rejects.toMatchObject({
      status: "error",
      message: message("403 (ErrorAccessDenied)"),
      codes: ["ErrorAccessDenied"],
    });
    await expect(get()).rejects.toMatchObject({ message: message("404"), codes: [] });
    await expect(get()).rejects.toMatchObject({ message: message("503") });
    await expect(get()).rejects.toMatchObject({ message: message("302") });
  });

  it("reads the codes nested in an error, and says when there is no mailbox", async () => {
    const { get } = setup([
      refuse(400, {
        code: "badRequest",
        innerError: { code: "400", innererror: { code: "SyncStateNotFound" } },
      }),
      refuse(404, { code: "MailboxNotEnabledForRESTAPI" }),
    ]);
    await expect(get()).rejects.toMatchObject({ codes: ["badRequest", "SyncStateNotFound"] });
    await expect(get()).rejects.toThrow("this Microsoft account has no Outlook mailbox");
  });

  it.each([
    [410, "gone", true],
    [400, "syncStateNotFound", true],
    [404, "ErrorItemNotFound", false],
  ])("knows when a link has ended (%s %s)", async (status, code, linkEnded) => {
    const { get } = setup([refuse(status, { code })]);
    await expect(get()).rejects.toMatchObject({ linkEnded });
  });

  it("names the fields of an answer it cannot read, never the values", async () => {
    const { get } = setup([Response.json({ id: 5 }), new Response("nonsense")]);
    await expect(get()).rejects.toThrow(/cannot read for .*inbox: id$/);
    await expect(get()).rejects.toThrow(/all of it$/);
  });

  it("stops reading a far too large answer", async () => {
    const { get } = setup([new Response(new Uint8Array(21 * 1024 * 1024))]);
    await expect(get()).rejects.toThrow("Microsoft sent a far too large answer");
  });

  it("reports the network by its code only, and an abort as itself", async () => {
    const down = new TypeError("secret detail", { cause: { code: "ENOTFOUND" } });
    const { get, client, sent } = setup([down]);
    await expect(get()).rejects.toThrow(/^could not reach Microsoft \(ENOTFOUND\)$/);
    const stop = AbortSignal.abort(new Error("stopped"));
    await expect(client.get(endpoints.inbox(), stop)).rejects.toThrow("stopped");
    expect(sent).toHaveLength(1);
  });
});

describe("messages", () => {
  const since = Date.UTC(2026, 11, 1);

  it("reads a folder page by page and ends with the link for the next round", async () => {
    const { client, sent } = setup([
      Response.json({
        "@odata.context": "ignored",
        "@odata.nextLink": link("two"),
        value: [
          {
            "@odata.etag": "ignored",
            id: "m1",
            subject: null,
            from: { emailAddress: { name: "Dana", address: "dana@example.com" } },
            body: { contentType: "text", content: "Hello" },
          },
        ],
      }),
      Response.json({
        "@odata.deltaLink": link("done"),
        value: [{ id: "m0", "@removed": { reason: "deleted" } }],
      }),
    ]);
    const first = await client.get(endpoints.messages("in/box", since), signal());
    expect(first).toEqual({
      next: link("two"),
      items: [
        {
          id: "m1",
          subject: null,
          from: { emailAddress: { name: "Dana", address: "dana@example.com" } },
          body: { contentType: "text", content: "Hello" },
        },
      ],
    });
    const second = await client.get(endpoints.moreMessages(first.next ?? ""), signal());
    expect(second).toEqual({
      delta: link("done"),
      items: [{ id: "m0", "@removed": { reason: "deleted" } }],
    });

    const url = new URL(sent[0]?.url ?? "");
    expect(url.pathname).toBe("/v1.0/me/mailFolders/in%2Fbox/messages/delta");
    expect(url.searchParams.get("$filter")).toBe("receivedDateTime ge 2026-12-01T00:00:00.000Z");
    expect(url.searchParams.get("$orderby")).toBe("receivedDateTime desc");
    const fields = url.searchParams.get("$select")?.split(",");
    expect(fields).toContain("body");
    expect(fields).not.toContain("id");
    expect(fields).not.toContain("@removed");
    // Page links are used as they came. The wishes are not in them.
    expect(sent[1]?.url).toBe(link("two"));
    for (const { headers } of sent) {
      expect(headers.get("prefer")).toBe(
        'IdType="ImmutableId", odata.maxpagesize=50, outlook.body-content-type="text"',
      );
    }
  });

  it.each([
    "https://evil.example/v1.0/me/messages",
    "https://graph.microsoft.com.evil.example/v1.0/me",
    "https://graph.microsoft.com@evil.example/v1.0/me",
    "https://user:pw@graph.microsoft.com/v1.0/me",
    "http://graph.microsoft.com/v1.0/me",
    "https://graph.microsoft.com:8443/v1.0/me",
    "https://graph.microsoft.com/v1.0/../beta/me",
    "/v1.0/me",
    `${GRAPH}/me?x=${"y".repeat(9000)}`,
  ])("refuses a link that is not Graph's own (%.60s)", async (bad) => {
    expect(() => endpoints.moreMessages(bad)).toThrow();
    const { client } = setup([Response.json({ value: [], "@odata.nextLink": bad })]);
    const err = await client.get(endpoints.messages("inbox", since), signal()).catch((e) => e);
    expect(String(err)).toMatch(/cannot read for .*delta: @odata\.nextLink$/);
  });

  it("refuses a page with no way on, or two", async () => {
    const both = { "@odata.nextLink": link("a"), "@odata.deltaLink": link("b") };
    const { client } = setup([Response.json({ value: [] }), Response.json({ value: [], ...both })]);
    const get = () => client.get(endpoints.messages("inbox", since), signal());
    await expect(get()).rejects.toThrow(/@odata\.nextLink$/);
    await expect(get()).rejects.toThrow(/@odata\.nextLink$/);
  });
});
