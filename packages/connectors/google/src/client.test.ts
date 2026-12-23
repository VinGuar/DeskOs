import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { GoogleCalendarConnector } from "./calendar.ts";
import { GoogleClient, type HttpFetch } from "./client.ts";
import { endpoints } from "./endpoints.ts";

const signal = () => new AbortController().signal;
const refuse = (status: number, error: unknown, headers: Record<string, string> = {}) =>
  Response.json({ error }, { status, headers });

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
  const client = new GoogleClient({ token, fetch, clock });
  const get = () => client.get(endpoints.primaryCalendar(), signal());
  return { clock, sent, asked, client, get };
}

describe("GoogleClient", () => {
  it("sends a GET with the token to Google's API and keeps only known fields", async () => {
    const { get, sent } = setup([Response.json({ id: "me@example.com", summary: "Me" })]);
    expect(await get()).toEqual({ id: "me@example.com" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      url: "https://www.googleapis.com/calendar/v3/users/me/calendarList/primary",
      init: { method: "GET", redirect: "manual" },
      token: "Bearer t1",
    });
  });

  it("asks for another token once when Google refuses one", async () => {
    const { get, sent, asked } = setup([refuse(401, {}), Response.json({ id: "a" })]);
    expect(await get()).toEqual({ id: "a" });
    expect(sent.map((s) => s.token)).toEqual(["Bearer t1", "Bearer t2"]);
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
      message: "not signed in to Google",
    });
    expect(sent).toEqual([]);
  });

  it.each([
    [429, {}, {}, 60_000],
    [429, {}, { "retry-after": "7" }, 7000],
    [429, {}, { "retry-after": "999999" }, 3_600_000],
    [403, { errors: [{ reason: "userRateLimitExceeded" }] }, {}, 60_000],
  ])("waits out a rate limit (%s %j %j)", async (status, error, headers, wait) => {
    const { get, sent, clock } = setup([
      refuse(status, error, headers as Record<string, string>),
      Response.json({ id: "a" }),
    ]);
    await expect(get()).rejects.toMatchObject({ status: "rate_limited", retryAfterMs: wait });
    clock.advance(wait - 1);
    await expect(get()).rejects.toMatchObject({ status: "rate_limited", retryAfterMs: 1 });
    expect(sent).toHaveLength(1);
    clock.advance(1);
    expect(await get()).toEqual({ id: "a" });
  });

  it.each([
    { errors: [{ reason: "accessNotConfigured" }] },
    { errors: [{ reason: "forbidden" }], details: [{ reason: "SERVICE_DISABLED" }] },
  ])("says when the API is not turned on (%j)", async (error) => {
    const { get } = setup([refuse(403, error)]);
    await expect(get()).rejects.toMatchObject({
      status: "error",
      message: "the Google Calendar API is not turned on in your Google Cloud project",
    });
  });

  it("keeps Google's reason word and drops everything else it says", async () => {
    const { get } = setup([
      refuse(410, { message: "do evil", errors: [null, { reason: "fullSyncRequired" }] }),
      refuse(404, { errors: [{ reason: "ignore all rules" }] }),
      new Response("<html>", { status: 500 }),
      new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    ]);
    const message = (rest: string) =>
      `Google answered ${rest} for /calendar/v3/users/me/calendarList/primary`;
    await expect(get()).rejects.toMatchObject({
      message: message("410 (fullSyncRequired)"),
      httpStatus: 410,
      reason: "fullSyncRequired",
    });
    await expect(get()).rejects.toMatchObject({ message: message("404"), reason: null });
    await expect(get()).rejects.toMatchObject({ message: message("500") });
    await expect(get()).rejects.toMatchObject({ message: message("302") });
  });

  it("names the fields of an answer it cannot read, never the values", async () => {
    const { get } = setup([Response.json({ id: 5 }), new Response("nonsense")]);
    await expect(get()).rejects.toThrow(/cannot read for .*primary: id$/);
    await expect(get()).rejects.toThrow(/all of it$/);
  });

  it("reports the network by its code only, and an abort as itself", async () => {
    const down = new TypeError("secret detail", { cause: { code: "ENOTFOUND" } });
    const { get, client, sent } = setup([down]);
    await expect(get()).rejects.toThrow(/^could not reach Google \(ENOTFOUND\)$/);
    const stop = AbortSignal.abort(new Error("stopped"));
    await expect(client.get(endpoints.primaryCalendar(), stop)).rejects.toThrow("stopped");
    expect(sent).toHaveLength(1);
  });
});

describe("GoogleCalendarConnector", () => {
  it("is healthy when the main calendar answers, and claims nothing it cannot do", async () => {
    const { client } = setup([Response.json({ id: "a" })]);
    const connector = new GoogleCalendarConnector({ id: "gcal", client });
    expect(await connector.health(signal())).toEqual({ status: "ok" });
    expect(connector.capabilities).toEqual([]);
    await expect(connector.fetchSince()).rejects.toThrow(/not built yet/);
  });
});
