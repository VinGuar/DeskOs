import type { RawItem } from "@deskos/core";
import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { SlackClient } from "./client.ts";
import { SlackConnector } from "./connector.ts";
import { SLACK_SCOPES } from "./endpoints.ts";
import { FakeSlack, failed } from "./fake-slack.ts";

const signal = () => new AbortController().signal;
const MINUTE = 60_000;
const DAY = 86_400_000;

function setup(channels: string[] = ["#general"]) {
  const clock = new FakeClock();
  const slack = new FakeSlack();
  slack.chats.push(
    { id: "C01", name: "general" },
    { id: "C02", name: "random" },
    { id: "D01", is_im: true, user: "U0ANN" },
    { id: "G01", name: "mpdm-ann--bob--me-1", is_mpim: true },
  );
  for (const [id, display_name] of [
    ["U0ANN", "Ann"],
    ["U0ME", "Grace"],
  ] as const) {
    slack.people.set(id, { id, name: id.toLowerCase(), profile: { display_name } });
  }
  const client = new SlackClient({ token: async () => "t", fetch: slack.fetch, clock });
  const make = (selected = channels) =>
    new SlackConnector({ id: "chat", client, clock, channels: selected });
  const connector = make();
  /** Slack's time, this many ms from now. */
  const ts = (ms = 0) => `${Math.floor((clock.now() + ms) / 1000)}.000100`;
  async function round(cursor: string | null, by = connector) {
    const items: RawItem[] = [];
    let next = cursor;
    let calls = 0;
    for (let more = true; more; calls++) {
      expect(calls).toBeLessThan(50);
      const page = await by.fetchSince(next, signal());
      items.push(...page.items);
      next = page.next;
      expect(next?.length).toBeLessThan(4096);
      more = page.more;
    }
    return { items, texts: items.map(textOf), next, calls };
  }
  const asked = (method: string) => slack.calls.filter((c) => c.method === method);
  return { clock, slack, connector, make, round, ts, asked };
}

function textOf(item: RawItem): string {
  const { id, text, status } = item.data as { id: string; text?: string; status?: string };
  return status === "deleted" ? `-${id}` : (text ?? "");
}

describe("SlackConnector", () => {
  it("reads direct and group messages and selected channels, then only what is new", async () => {
    const { slack, connector, round, ts, clock, asked } = setup();
    slack.say("C01", { ts: ts(-DAY), text: "in general" });
    slack.say("C01", { ts: ts(-40 * DAY), text: "too old" });
    slack.say("C02", { ts: ts(-DAY), text: "not selected" });
    slack.say("D01", { ts: ts(-DAY), text: "to me", user: "U0ME" });
    slack.say("G01", { ts: ts(-DAY), text: "to us" });
    const first = await round(null);
    expect(first.texts).toEqual(["in general", "to me", "to us"]);
    expect(first.items.map((i) => i.data)).toMatchObject([
      { channel: "general", from: { name: "Ann" } },
      { channel: "Ann", direct: true, from_me: true },
      { channel: "ann, bob, me", direct: true },
    ]);
    // For triage a direct conversation is one matter, a channel's message is its own.
    expect(first.items.map((i) => connector.triage(i))).toMatchObject([
      { thread: `C01:${ts(-DAY)}`, signals: [] },
      { thread: "D01", from_me: true, signals: [] },
      { thread: "G01", signals: ["direct"] },
    ]);
    expect(asked("conversations.history").map((c) => c.query.channel)).not.toContain("C02");
    expect(asked("users.info")).toHaveLength(2);

    clock.advance(10 * MINUTE);
    slack.say("C01", { ts: ts(-MINUTE), text: "news" });
    const second = await round(first.next);
    expect(second.texts).toEqual(["news"]);
    // Rounds overlap by 5 minutes, so the newest comes twice, as the same item.
    clock.advance(10 * MINUTE);
    const third = await round(second.next);
    expect(third.items).toEqual(second.items);
    clock.advance(10 * MINUTE);
    expect((await round(third.next)).texts).toEqual([]);
  });

  it("finds new replies to earlier messages, edits, and deleted messages", async () => {
    const { slack, round, ts, clock } = setup();
    const [root, other, quiet] = [ts(-2 * DAY), ts(-DAY), ts(-DAY / 2)];
    slack.say("C01", { ts: root, text: "question" });
    slack.say("C01", { ts: ts(-DAY - MINUTE), thread_ts: root, text: "old reply" });
    slack.say("C01", { ts: other, text: "typo" });
    slack.say("C01", { ts: quiet, text: "wrong channel" });
    const first = await round(null);
    expect(first.texts).toEqual(["wrong channel", "typo", "question", "old reply"]);

    clock.advance(10 * MINUTE);
    slack.say("C01", { ts: ts(-2 * MINUTE), thread_ts: root, text: "answer" });
    slack.change("C01", other, { text: "fixed", edited: { ts: ts(-MINUTE) } });
    slack.change("C01", quiet, { text: "This message was deleted.", subtype: "tombstone" });
    const second = await round(first.next);
    expect(second.texts).toEqual([`-C01:${quiet}`, "fixed", "answer"]);
    expect(second.items[2]?.data).toMatchObject({ thread_id: `C01:${root}` });
  });

  it("leaves out Slack's own notes", async () => {
    const { slack, round, ts } = setup();
    slack.say("C01", { ts: ts(-MINUTE), subtype: "channel_join" });
    slack.say("C01", { ts: ts(-2 * MINUTE), hidden: true });
    expect((await round(null)).texts).toEqual([]);
  });

  it("goes on where it stopped, also after a restart in the middle of a thread", async () => {
    const { slack, make, ts } = setup();
    slack.perPage = 3;
    const root = ts(-3 * DAY);
    const said: string[] = [];
    const say = (text: string, message: { ts: string; thread_ts?: string }) => {
      said.push(text);
      slack.say("C01", { text, user: `U${100 + said.length}`, ...message });
    };
    say("root", { ts: root });
    for (let i = 0; i < 60; i++) say(`r${i}`, { ts: ts(-2 * DAY + i * 1000), thread_ts: root });
    for (let i = 0; i < 60; i++) say(`m${i}`, { ts: ts(-DAY + i * 1000) });
    const texts: string[] = [];
    let next: string | null = null;
    let calls = 0;
    for (let more = true; more; calls++) {
      expect(calls).toBeLessThan(50);
      const before = slack.calls.length;
      const page = await make().fetchSince(next, signal());
      expect(slack.calls.length - before).toBeLessThan(50);
      texts.push(...page.items.map(textOf));
      next = page.next;
      more = page.more;
    }
    expect(calls).toBeGreaterThan(2);
    expect(texts).toHaveLength(said.length);
    expect(new Set(texts)).toEqual(new Set(said));
  });

  it("stops after 15 seconds", async () => {
    const { slack, round, ts, clock } = setup();
    for (const chat of ["C01", "D01", "G01"]) slack.say(chat, { ts: ts(-DAY) });
    slack.refuse.set("conversations.history", () => {
      clock.advance(16_000);
      return undefined;
    });
    const { texts, calls } = await round(null);
    expect(texts).toHaveLength(3);
    expect(calls).toBeGreaterThan(2);
  });

  it("keeps what it has when Slack's limit is reached, and says so next time", async () => {
    const { slack, connector, round, ts, clock } = setup();
    for (const chat of ["C01", "D01", "G01"]) slack.say(chat, { ts: ts(-DAY), text: chat });
    slack.refuse.set("conversations.history", (q) =>
      q.get("channel") === "D01"
        ? failed("ratelimited", { status: 429, headers: { "retry-after": "30" } })
        : undefined,
    );
    const page = await connector.fetchSince(null, signal());
    expect(page.items.map(textOf)).toEqual(["C01"]);
    expect(page.more).toBe(true);
    await expect(connector.fetchSince(page.next, signal())).rejects.toMatchObject({
      status: "rate_limited",
      retryAfterMs: 30_000,
    });
    slack.refuse.clear();
    clock.advance(30_000);
    expect((await round(page.next)).texts).toEqual(["D01", "G01"]);
  });

  it("passes over a conversation Slack keeps failing on, and catches up later, also after a restart", async () => {
    const { slack, connector, round, ts, clock, make } = setup();
    for (const chat of ["C01", "D01", "G01"]) slack.say(chat, { ts: ts(-DAY), text: chat });
    slack.refuse.set("conversations.history", (q) =>
      q.get("channel") === "C01" ? failed("internal_error") : undefined,
    );
    for (let i = 0; i < 2; i++) {
      await expect(connector.fetchSince(null, signal())).rejects.toMatchObject({ status: "error" });
    }
    const first = await round(null);
    expect(first.texts).toEqual(["D01", "G01"]);
    expect(await connector.health(signal())).toEqual({
      status: "degraded",
      message: "Slack failed on 1 conversation",
    });
    slack.refuse.clear();
    clock.advance(10 * MINUTE);
    const later = make();
    const caught = await round(first.next, later);
    expect(caught.texts).toEqual(["C01"]);
    expect(await later.health(signal())).toEqual({ status: "ok" });
    expect(caught.next).not.toContain("owed");
  });

  it("does not pass over anything when a permission or the connection is missing", async () => {
    const { slack, connector } = setup();
    slack.refuse.set("conversations.history", () => failed("missing_scope"));
    for (let i = 0; i < 5; i++) {
      await expect(connector.fetchSince(null, signal())).rejects.toThrow("lacks a permission");
    }
    slack.refuse.set("conversations.history", () => new Response("", { status: 503 }));
    for (let i = 0; i < 5; i++) {
      await expect(connector.fetchSince(null, signal())).rejects.toThrow("503");
    }
  });

  it("skips a conversation the owner has just left", async () => {
    const { slack, connector, round, ts } = setup();
    slack.say("D01", { ts: ts(-DAY), text: "still here" });
    slack.refuse.set("conversations.history", (q) =>
      q.get("channel") === "C01" ? failed("not_in_channel") : undefined,
    );
    expect((await round(null)).texts).toEqual(["still here"]);
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("starts a conversation over once when Slack refuses a page", async () => {
    const { slack, round, ts } = setup();
    slack.perPage = 2;
    for (let i = 1; i <= 4; i++) slack.say("C01", { ts: ts(-i * DAY), text: `m${i}` });
    let refusals = 0;
    slack.refuse.set("conversations.history", (q) =>
      q.has("cursor") && refusals++ === 0 ? failed("invalid_cursor") : undefined,
    );
    expect((await round(null)).texts).toEqual(["m1", "m2", "m1", "m2", "m3", "m4"]);
  });

  it("uses the id of people Slack does not show", async () => {
    const { slack, round, ts, asked } = setup();
    slack.say("C01", { ts: ts(-DAY), user: "U0GONE", text: "bye <@U0GONE>" });
    const { items } = await round(null);
    expect(items[0]?.data).toMatchObject({ from: { name: "U0GONE" }, text: "bye @U0GONE" });
    expect(asked("users.info")).toHaveLength(1);
  });

  it("starts over with other channels or another account", async () => {
    const { slack, make, round, ts, clock } = setup();
    slack.say("C01", { ts: ts(-DAY), text: "general" });
    slack.say("C02", { ts: ts(-DAY), text: "random" });
    const { next } = await round(null);
    clock.advance(10 * MINUTE);
    expect((await round(next, make(["general", "C02"]))).texts).toEqual(["general", "random"]);
    slack.me = "U0NEW";
    expect((await round(next, make())).texts).toEqual(["general"]);
  });

  it("reports selected channels it cannot find", async () => {
    const { slack, make } = setup();
    const connector = make(["general", "#nope", "gone"]);
    expect(await connector.health(signal())).toEqual({
      status: "degraded",
      message: "2 selected channels not found among those you are in",
    });
    slack.chats.push({ id: "C03", name: "nope" }, { id: "C04", name: "gone" });
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it("names the permissions the app lacks, when Slack says which it has", async () => {
    const { slack, connector } = setup();
    slack.scopes = SLACK_SCOPES.filter((s) => s !== "im:history" && s !== "users:read").join(", ");
    expect(await connector.health(signal())).toEqual({
      status: "error",
      message: "the Slack app lacks permissions: im:history, users:read",
    });
    slack.scopes = null;
    expect(await connector.health(signal())).toEqual({ status: "ok" });
  });

  it.each(["", "{}", "nonsense", '{"v":2}'])("starts over with cursor %j", async (cursor) => {
    const { slack, round, ts } = setup();
    slack.say("C01", { ts: ts(-DAY), text: "hello" });
    expect((await round(cursor)).texts).toEqual(["hello"]);
  });

  it("stops when it is told to", async () => {
    const { connector } = setup();
    await expect(connector.fetchSince(null, AbortSignal.abort(new Error("stop")))).rejects.toThrow(
      "stop",
    );
  });
});
