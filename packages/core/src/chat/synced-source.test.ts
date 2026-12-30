import path from "node:path";
import { FakeClock, FakeConnector, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLog } from "../audit/audit-log.ts";
import type { ItemDescription, RawItem } from "../connectors/connector.ts";
import { ConnectorHost } from "../connectors/connector-host.ts";
import {
  describeCalendarEvent,
  describeChatMessage,
  describeDocument,
} from "../connectors/describe.ts";
import { SyncedItemStore } from "../connectors/synced-items.ts";
import { type ContextQuery, queryTerms } from "./context.ts";
import { SyncedContextSource } from "./synced-source.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const signal = new AbortController().signal;
const q = (text: string, limit = 8): ContextQuery => ({ text, terms: queryTerms(text), limit });
const NOW = Date.parse("2026-12-29T12:00:00Z");
const hoursFromNow = (h: number) => new Date(NOW + h * 3600_000).toISOString();

/** Describes the shared shapes, and answers in the thread a message is in. */
class Describing extends FakeConnector {
  describe(item: RawItem): ItemDescription | null {
    const provider = this.provider;
    if (item.kind === "chat.message") {
      const data = item.data as { id: string };
      return describeChatMessage(item, { provider, reply: { type: "message", target: data.id } });
    }
    if (item.kind === "calendar.event") return describeCalendarEvent(item, { provider });
    if (item.kind === "docs.document") return describeDocument(item, { provider });
    return null;
  }
}

const message = (id: string, from: string, text: string, at = hoursFromNow(-30)): RawItem => ({
  source_id: `message:${id}`,
  kind: "chat.message",
  occurred_at: at,
  data: { id, from: { name: from }, channel: "#plans", text },
  raw: ["text"],
});

const event = (id: string, summary: string, at: string): RawItem => ({
  source_id: `event:${id}`,
  kind: "calendar.event",
  occurred_at: at,
  data: {
    id,
    status: "confirmed",
    summary,
    start: { dateTime: at },
    end: { dateTime: at },
    htmlLink: `https://calendar.example.com/${id}`,
  },
  raw: ["description"],
});

async function setup(workspaceId = "ws") {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const internalDir = path.join(t.dir, ".deskos");
  const clock = new FakeClock(NOW);
  const audit = new AuditLog({ internalDir, workspaceId, clock });
  const errors: unknown[] = [];
  const host = new ConnectorHost({ workspaceId, audit, clock, onError: (e) => errors.push(e) });
  const items = new SyncedItemStore({ internalDir, workspaceId, clock });
  const chat = new Describing({ id: "team-chat", kind: "chat", provider: "Chatter" });
  await host.add(chat);
  const source = new SyncedContextSource({ items, host, clock });
  cleanups.push(() => source.close());
  return { host, items, source, chat, clock, errors };
}

describe("Ask over synced items", () => {
  it("finds an item by its words, described by its connector", async () => {
    const s = await setup();
    await s.items.store("team-chat", [
      message("C1:1", "Sam Lee", "Can you send the launch numbers by Friday?"),
      message("C1:2", "Ana", "Coffee at noon"),
    ]);

    const found = await s.source.search(q("launch numbers"), signal);

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: "message",
      id: "team-chat/message:C1:1",
      title: "Sam Lee in #plans: Can you send the launch numbers by Friday?",
      relevance: "match",
      score: 1,
    });
    expect(found[0]?.text).toContain("From: Sam Lee");
    expect(found[0]?.text).toContain("Where: #plans (Chatter)");
    expect(found[0]?.text).toContain("Can you send the launch numbers by Friday?");
  });

  it("finds items by who wrote them and by where they came from", async () => {
    const s = await setup();
    await s.items.store("team-chat", [message("C1:1", "Sam Lee", "numbers please")]);

    expect(await s.source.search(q("what did Sam ask"), signal)).toHaveLength(1);
    expect(await s.source.search(q("anything in Chatter"), signal)).toHaveLength(1);
  });

  it("adds what is coming up and what just came in, below every match", async () => {
    const s = await setup();
    await s.items.store("team-chat", [
      message("C1:1", "Sam", "budget review notes"),
      message("C1:2", "Ana", "on my way", hoursFromNow(-1)),
      message("C1:3", "Old", "long ago", hoursFromNow(-48)),
      event("e1", "Design sync", hoursFromNow(3)),
      event("e2", "Next month", hoursFromNow(24 * 30)),
    ]);

    const found = await s.source.search(q("budget"), signal);

    expect(found.map((f) => [f.id, f.relevance])).toEqual([
      ["team-chat/message:C1:1", "match"],
      ["team-chat/message:C1:2", "recent"],
      ["team-chat/event:e1", "recent"],
    ]);
    expect(Math.max(...found.slice(1).map((f) => f.score))).toBeLessThan(0.5);
    // With no words to search, the background is still there for planning.
    expect((await s.source.search(q("what is on"), signal)).map((f) => f.id)).toEqual([
      "team-chat/message:C1:2",
      "team-chat/event:e1",
    ]);
  });

  it("follows what the store is told: new, changed, removed, purged, cleared", async () => {
    const s = await setup();
    await s.items.store("team-chat", [message("C1:1", "Sam", "first draft of the plan")]);
    expect(await s.source.search(q("draft"), signal)).toHaveLength(1);

    await s.items.store("team-chat", [
      message("C1:1", "Sam", "final version of the plan"),
      message("C1:2", "Ana", "another draft"),
    ]);
    expect((await s.source.search(q("final"), signal)).map((f) => f.id)).toEqual([
      "team-chat/message:C1:1",
    ]);
    expect((await s.source.search(q("draft"), signal)).map((f) => f.id)).toEqual([
      "team-chat/message:C1:2",
    ]);

    await s.items.store("team-chat", [
      { source_id: "message:C1:2", kind: "chat.message", data: { id: "C1:2", status: "deleted" } },
    ]);
    expect(await s.source.search(q("draft"), signal)).toEqual([]);

    await s.items.purge("team-chat", NOW + 1);
    const purged = await s.source.search(q("Sam"), signal);
    expect(purged).toHaveLength(1);
    expect(purged[0]?.text).not.toContain("final version");
    expect(purged[0]?.text).toContain("deleted after the retention period");
    expect(await s.source.search(q("final"), signal)).toEqual([]);

    await s.items.clear("team-chat");
    expect(await s.source.search(q("Sam"), signal)).toEqual([]);
  });

  it("indexes what arrives while it reads everything the first time", async () => {
    const s = await setup();
    await s.items.store("team-chat", [message("C1:1", "Sam", "alpha")]);
    const first = s.source.search(q("alpha"), signal);
    await s.items.store("team-chat", [message("C1:2", "Ana", "beta")]);
    await first;
    expect(await s.source.search(q("beta"), signal)).toHaveLength(1);
  });

  it("reads nothing of a connector with reading off, or one that is gone", async () => {
    const s = await setup();
    await s.items.store("team-chat", [message("C1:1", "Sam", "launch plan")]);
    expect(await s.source.search(q("launch"), signal)).toHaveLength(1);

    await s.host.configure("team-chat", { capabilities: ["draft"] });
    expect(await s.source.search(q("launch"), signal)).toEqual([]);
    expect(await s.source.resolve("message", "team-chat/message:C1:1")).toBeNull();

    await s.host.configure("team-chat", {});
    expect(await s.source.search(q("launch"), signal)).toHaveLength(1);
    await s.host.remove("team-chat");
    expect(await s.source.search(q("launch"), signal)).toEqual([]);
  });

  it("leaves out items its connector does not describe", async () => {
    const s = await setup();
    await s.items.store("team-chat", [
      { source_id: "other:1", kind: "other.thing", data: { text: "launch" } },
    ]);
    expect(await s.source.search(q("launch"), signal)).toEqual([]);
  });

  it("opens a citation as an item, and only as the kind it was sent as", async () => {
    const s = await setup();
    await s.items.store("team-chat", [event("e1", "Design sync", hoursFromNow(3))]);
    const id = "team-chat/event:e1";

    expect(await s.source.resolve("event", id)).toEqual({
      kind: "event",
      id,
      title: "Design sync",
      view: "item",
    });
    expect(await s.source.resolve("message", id)).toBeNull();
    expect(await s.source.resolve("event", "team-chat/event:gone")).toBeNull();
    expect(await s.source.resolve("event", "event:e1")).toBeNull();
    expect(await s.source.resolve("event", "Bad Id/event:e1")).toBeNull();

    expect(await s.source.open(id)).toMatchObject({
      id,
      kind: "event",
      title: "Design sync",
      connector: "team-chat",
      provider: "Chatter",
      link: "https://calendar.example.com/e1",
      occurred_at: hoursFromNow(3),
    });
  });

  it("says where a reply goes only while the connector may draft", async () => {
    const s = await setup();
    await s.items.store("team-chat", [message("C1:1", "Sam", "numbers?")]);
    const id = "team-chat/message:C1:1";

    expect(await s.source.replyTarget("message", id)).toEqual({
      connector: "team-chat",
      type: "message",
      target: "C1:1",
    });
    await s.host.configure("team-chat", { capabilities: ["read"] });
    expect(await s.source.replyTarget("message", id)).toBeNull();
    expect(await s.source.open(id)).not.toHaveProperty("reply");
  });

  it("never reads another workspace's items", async () => {
    const a = await setup("ws-a");
    const b = await setup("ws-b");
    await b.items.store("team-chat", [message("C9:1", "Zed", "secret merger plans")]);

    expect(await a.source.search(q("merger plans"), signal)).toEqual([]);
    expect(await a.source.resolve("message", "team-chat/message:C9:1")).toBeNull();
    expect(await b.source.search(q("merger plans"), signal)).toHaveLength(1);
  });

  it("stops before reading items once the question is cancelled", async () => {
    const s = await setup();
    await s.items.store("team-chat", [message("C1:1", "Sam", "launch")]);
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await s.source.search(q("launch"), cancelled.signal)).toEqual([]);
  });
});

describe("ConnectorHost.describe", () => {
  it("makes a title one line and cuts what is too long", async () => {
    const s = await setup();
    const odd = new FakeConnector({ id: "odd", kind: "docs", provider: "Odd" });
    Object.assign(odd, {
      describe: (): ItemDescription => ({
        kind: "document",
        title: `line one\nline two ${"x".repeat(400)}`,
        text: "y".repeat(30_000),
      }),
    });
    await s.host.add(odd);
    const got = s.host.describe("odd", { source_id: "d", kind: "docs.document", data: {} });
    expect(got?.title.startsWith("line one line two")).toBe(true);
    expect(got?.title.length).toBe(300);
    expect(got?.text.length).toBe(20_000);
    expect(got?.text.endsWith(" [cut]")).toBe(true);
  });

  it("refuses descriptions it cannot trust, and survives a throwing connector", async () => {
    const s = await setup();
    const answers: unknown[] = [
      { kind: "note", title: "t", text: "" },
      { kind: "document", title: "t", text: "", link: "javascript:alert(1)" },
      { kind: "document", title: "t", text: "", link: "http://plain.example.com" },
      { kind: "document", title: "t", text: "", extra: true },
      "not an object",
    ];
    const odd = new FakeConnector({ id: "odd", kind: "docs", provider: "Odd" });
    let next = 0;
    Object.assign(odd, {
      describe: () => {
        if (next >= answers.length) throw new Error("boom");
        return answers[next++];
      },
    });
    await s.host.add(odd);
    const item = { source_id: "d", kind: "docs.document", data: {} };
    for (let i = 0; i <= answers.length; i++) expect(s.host.describe("odd", item)).toBeNull();
    expect(s.errors.length).toBeGreaterThanOrEqual(4);
  });

  it("names only connectors that describe and may read", async () => {
    const s = await setup();
    await s.host.add(new FakeConnector({ id: "plain", kind: "docs" }));
    expect(s.host.describing()).toEqual([{ id: "team-chat", kind: "chat", provider: "Chatter" }]);
    await s.host.configure("team-chat", { enabled: false });
    expect(s.host.describing()).toEqual([]);
  });
});
