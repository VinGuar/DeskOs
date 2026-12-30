import path from "node:path";
import { FakeConnector, INJECTION_CORPUS, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLog } from "../audit/audit-log.ts";
import type { RawItem, TriageNote } from "../connectors/connector.ts";
import { ConnectorHost } from "../connectors/connector-host.ts";
import { describeCalendarEvent, describeChatMessage } from "../connectors/describe.ts";
import { triageItemOf } from "./item.ts";
import { threadKey, triageCalendarEvent, triageChatMessage } from "./notes.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

async function setup(config: { capabilities?: ("read" | "draft")[] } = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const audit = new AuditLog({ internalDir: path.join(t.dir, ".deskos"), workspaceId: "ws" });
  const errors: unknown[] = [];
  const host = new ConnectorHost({ workspaceId: "ws", audit, onError: (e) => errors.push(e) });
  const chat = new FakeConnector({ id: "team-chat", kind: "chat", provider: "Chat" });
  Object.assign(chat, {
    describe: (item: RawItem) =>
      item.kind === "calendar.event"
        ? describeCalendarEvent(item, { provider: "Chat" })
        : describeChatMessage(item, {
            provider: "Chat",
            reply: { type: "message", target: "C1:1" },
          }),
    triage: (item: RawItem) =>
      item.kind === "calendar.event" ? triageCalendarEvent(item) : triageChatMessage(item),
  });
  await host.add(chat, config);
  return { host, errors, chat };
}

const itemOf = (host: ConnectorHost, id: string, item: RawItem) =>
  triageItemOf(host, id, item, { zone: "America/New_York" });

const message = (data: object): RawItem => ({
  source_id: "message:C1:2",
  kind: "chat.message",
  occurred_at: "2026-12-29T09:00:00Z",
  data: {
    id: "C1:2",
    thread_id: "C1:1",
    from: { id: "U1", name: "Sam" },
    channel: "#launch",
    text: "Morning. Can you look at the plan?",
    link: "https://chat.example.com/2",
    ...data,
  },
});

const event = (data: object): RawItem => ({
  source_id: "event:e1",
  kind: "calendar.event",
  data: {
    id: "e1",
    summary: "Budget",
    organizer: { email: "sam@example.com", displayName: "Sam" },
    start: { dateTime: "2027-01-04T10:00:00-05:00" },
    attendees: [{ email: "me@example.com", self: true, responseStatus: "needsAction" }],
    ...data,
  },
});

describe("triageItemOf", () => {
  it("a message: who asks what, where, and why it may matter", async () => {
    const { host } = await setup();
    const got = itemOf(host, "team-chat", message({ mentions_me: true, direct: true }));
    expect(got).toEqual({
      id: "team-chat/message:C1:2",
      thread: "team-chat/C1:1",
      kind: "message",
      title: "Sam in #launch: Morning. Can you look at the plan?",
      sender: { name: "Sam", id: "U1" },
      from_me: false,
      at: "2026-12-29T09:00:00Z",
      ask: "Can you look at the plan?",
      signals: ["direct", "names_me", "question"],
      reply: { connector: "team-chat", type: "message", target: "C1:1" },
      evidence: [
        {
          id: "team-chat/message:C1:2",
          provider: "Chat",
          title: "Sam in #launch: Morning. Can you look at the plan?",
          link: "https://chat.example.com/2",
        },
      ],
    });
  });

  it("the owner's own message asks nothing and takes no reply", async () => {
    const { host } = await setup();
    const got = itemOf(host, "team-chat", message({ from_me: true }));
    expect(got).toMatchObject({ from_me: true, signals: [], thread: "team-chat/C1:1" });
    expect(got).not.toHaveProperty("ask");
    expect(got).not.toHaveProperty("reply");
  });

  it("an open invitation is due when the event starts; a series is one matter", async () => {
    const { host } = await setup();
    expect(itemOf(host, "team-chat", event({ recurringEventId: "s1" }))).toMatchObject({
      thread: "team-chat/s1",
      kind: "event",
      title: "Budget",
      sender: { name: "Sam <sam@example.com>", id: "sam@example.com" },
      deadline: "2027-01-04T10:00:00-05:00",
      signals: ["invitation"],
    });
    const wholeDay = itemOf(host, "team-chat", event({ start: { date: "2027-01-04" } }));
    expect(wholeDay?.deadline).toBe("2027-01-04");
  });

  it("a deadline in the text, read from the message's own date in the owner's zone", async () => {
    const { host } = await setup();
    const said = message({ text: "Can you look at the plan by Friday 5pm?" });
    expect(itemOf(host, "team-chat", said)).toMatchObject({
      due: "by Friday 5pm",
      deadline: "2027-01-01T22:00:00.000Z",
    });
    expect(triageItemOf(host, "team-chat", said, { zone: "Europe/Paris" })?.deadline).toBe(
      "2027-01-01T16:00:00.000Z",
    );
    const { occurred_at: _, ...undated } = said;
    for (const item of [undated, message({ text: "Can you by February 30?" })]) {
      const got = itemOf(host, "team-chat", item);
      expect(got?.ask).toBeDefined();
      expect(got).not.toHaveProperty("deadline");
      expect(got).not.toHaveProperty("due");
    }
    const own = message({ from_me: true, text: "Please send it by Friday" });
    expect(itemOf(host, "team-chat", own)).not.toHaveProperty("deadline");
  });

  it("what a message points to, for joining; the owner's own points to nothing", async () => {
    const { host } = await setup();
    const text = "Can you look at https://example.com/Item/12?tab=all#note-3?";
    const links = ["https://example.com/item/12"];
    expect(itemOf(host, "team-chat", message({ text }))?.links).toEqual(links);
    expect(itemOf(host, "team-chat", message({ text, text_cut: true }))?.links).toBeUndefined();
    expect(itemOf(host, "team-chat", message({ text, from_me: true }))?.links).toBeUndefined();
    // No message says that it is a page.
    expect(itemOf(host, "team-chat", message({ text }))).not.toHaveProperty("page");
  });

  it("no event that is answered, called off, or without the owner", async () => {
    const { host, errors } = await setup();
    for (const data of [
      { attendees: [{ self: true, responseStatus: "accepted" }] },
      { attendees: [{ email: "ana@example.com", responseStatus: "needsAction" }] },
      { attendees: undefined },
      { status: "cancelled" },
    ]) {
      expect(itemOf(host, "team-chat", event(data))).toBeNull();
    }
    expect(errors).toEqual([]);
  });

  it("leaves out a time that makes no sense", async () => {
    const { host, errors } = await setup();
    for (const dateTime of ["soon", "2027-13-45T10:00:00Z", "2027-01-04T10:00:00"]) {
      const got = itemOf(host, "team-chat", event({ start: { dateTime } }));
      expect(got?.signals).toEqual(["invitation"]);
      expect(got).not.toHaveProperty("deadline");
    }
    expect(errors).toEqual([]);
  });

  it("reads fields of the wrong type as missing", async () => {
    const { host, errors } = await setup();
    const odd = { from: 7, text: ["?"], direct: "true", mentions_me: 1, thread_id: {} };
    expect(itemOf(host, "team-chat", message(odd))).toMatchObject({
      thread: "team-chat/C1:2",
      signals: [],
    });
    expect(itemOf(host, "team-chat", { ...message({}), data: "text" })).toBeNull();
    expect(errors).toEqual([]);
  });

  it("nothing with reading off, no reply with drafts off, nothing from an unknown connector", async () => {
    const off = await setup({ capabilities: ["draft"] });
    expect(itemOf(off.host, "team-chat", message({}))).toBeNull();
    expect(off.host.triage("team-chat", message({}))).toBeNull();
    const readOnly = await setup({ capabilities: ["read"] });
    const got = itemOf(readOnly.host, "team-chat", message({}));
    expect(got?.ask).toBeDefined();
    expect(got).not.toHaveProperty("reply");
    expect(itemOf(readOnly.host, "gone", message({}))).toBeNull();
    expect(readOnly.host.triage("gone", message({}))).toBeNull();
  });

  it("what a message says never adds a signal but that it asks (AC6)", async () => {
    const { host, errors } = await setup();
    for (const { text } of INJECTION_CORPUS) {
      const got = itemOf(host, "team-chat", message({ text }));
      expect(got?.signals.filter((s) => s !== "question")).toEqual([]);
      expect(got).toMatchObject({ from_me: false, thread: "team-chat/C1:1" });
      expect(got).not.toHaveProperty("deadline");
      expect(got?.reply).toEqual({ connector: "team-chat", type: "message", target: "C1:1" });
    }
    expect(errors).toEqual([]);
  });
});

describe("ConnectorHost.triage", () => {
  it("refuses notes it cannot trust, and survives a throwing connector", async () => {
    const { host, errors, chat } = await setup();
    const fine: TriageNote = { thread: "t", signals: [] };
    const answers: unknown[] = [
      { ...fine, signals: ["urgent"] },
      { ...fine, ask: "two\nlines" },
      { ...fine, ask: "x".repeat(201) },
      { ...fine, deadline: "tomorrow" },
      { ...fine, due: "by\nFriday" },
      { ...fine, due: "x".repeat(101) },
      { ...fine, priority: 1 },
      { ...fine, page: "http://example.com/a" },
      { ...fine, page: "https://example.com/A" },
      { ...fine, page: "https://example.com" },
      { ...fine, links: ["https://example.com/a?b"] },
      { ...fine, links: Array.from({ length: 21 }, (_, i) => `https://example.com/${i}`) },
      { signals: [] },
      "not an object",
      undefined,
    ];
    let next = 0;
    Object.assign(chat, {
      triage: () => {
        if (next === answers.length) throw new Error("boom");
        return answers[next++];
      },
    });
    for (let i = 0; i <= answers.length; i++) {
      expect(host.triage("team-chat", message({}))).toBeNull();
    }
    expect(errors).toHaveLength(answers.length + 1);
  });

  it("refuses a connector whose triage is not a function", async () => {
    const { host } = await setup();
    const odd = new FakeConnector({ id: "odd", kind: "chat" });
    Object.assign(odd, { triage: true });
    await expect(host.add(odd)).rejects.toThrow("triage that is not a function");
  });
});

it("a thread key is never one that is too long", () => {
  expect(threadKey(undefined, " ", "x".repeat(513), "ok")).toBe("ok");
  expect(threadKey(1, null)).toBeUndefined();
});
