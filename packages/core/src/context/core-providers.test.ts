import path from "node:path";
import { FakeClock, FakeConnector, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLog } from "../audit/audit-log.ts";
import { SyncedContextSource } from "../chat/synced-source.ts";
import type { ItemDescription, RawItem } from "../connectors/connector.ts";
import { ConnectorHost } from "../connectors/connector-host.ts";
import { describeCalendarEvent, describeChatMessage, described } from "../connectors/describe.ts";
import { SyncedItemStore } from "../connectors/synced-items.ts";
import { workItemSchema } from "../entities/notes.ts";
import { NoteIndex } from "../search/note-index.ts";
import type { NoteReadResult } from "../vault/vault.ts";
import { EventsContextProvider, ThreadsContextProvider } from "./core-providers.ts";
import type { ContextSubject } from "./provider.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const signal = new AbortController().signal;
const NOW = Date.parse("2026-12-30T12:00:00Z");
const hours = (h: number) => new Date(NOW + h * 3600_000).toISOString();
/** A date, as this computer's calendar has it. */
const day = (offset: number) => {
  const d = new Date(NOW + offset * 86_400_000);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};

class Describing extends FakeConnector {
  describe(item: RawItem): ItemDescription | null {
    const provider = this.provider;
    const data = item.data as { subject?: string; text?: string };
    if (item.kind === "chat.message") return describeChatMessage(item, { provider });
    if (item.kind === "calendar.event") return describeCalendarEvent(item, { provider });
    if (item.kind === "email.message")
      return described("email", data.subject ?? "(no subject)", "", data.text);
    return null;
  }
}

const message = (id: string, text: string, at: string, extra: object = {}): RawItem => ({
  source_id: `message:${id}`,
  kind: "chat.message",
  occurred_at: at,
  data: { id, from: { name: "Sam" }, channel: "#plans", text, ...extra },
});
const mail = (id: string, subject: string, text: string, at: string, thread: string): RawItem => ({
  source_id: `mail:${id}`,
  kind: "email.message",
  occurred_at: at,
  data: { id, subject, text, thread_id: thread },
});
const event = (id: string, summary: string, from: string, to?: string): RawItem => {
  const time = (t: string) => (t.length === 10 ? { date: t } : { dateTime: t });
  return {
    source_id: `event:${id}`,
    kind: "calendar.event",
    ...(from.length === 10 ? {} : { occurred_at: from }),
    data: { id, status: "confirmed", summary, start: time(from), ...(to ? { end: time(to) } : {}) },
  };
};

function subject(title: string, fields: Record<string, unknown> = {}, body = ""): ContextSubject {
  const item = workItemSchema.parse({
    id: "w1",
    type: "work-item",
    title,
    created_at: hours(-100),
    updated_at: hours(-100),
    ...fields,
  });
  return { id: "w1", title, status: item.status, path: "Work/launch-w1.md", item, body };
}

async function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const internalDir = path.join(t.dir, ".deskos");
  const clock = new FakeClock(NOW);
  const workspaceId = "ws";
  const audit = new AuditLog({ internalDir, workspaceId, clock });
  const host = new ConnectorHost({ workspaceId, audit, clock });
  const items = new SyncedItemStore({ internalDir, workspaceId, clock });
  await host.add(new Describing({ id: "team", kind: "chat", provider: "Chatter" }));
  const synced = new SyncedContextSource({ items, host, clock });
  cleanups.push(() => synced.close());
  const index = new NoteIndex();
  const note = (type: string, id: string, title: string, fields: Record<string, unknown>) =>
    index.upsert(
      {
        status: "entity",
        path: `Notes/${type}-${id}.md`,
        frontmatter: {
          id,
          type,
          title,
          schema_version: 1,
          created_at: hours(-90),
          updated_at: hours(-90),
          ...fields,
        },
        body: "",
      } as NoteReadResult,
      { mtimeMs: 0, size: 0 },
    );
  return {
    items,
    note,
    host,
    threads: new ThreadsContextProvider({ index, synced }),
    events: new EventsContextProvider({ index, synced, clock }),
  };
}

describe("conversations about a work item", () => {
  it("gives one fact per conversation, by its latest message", async () => {
    const s = await setup();
    await s.items.store("team", [
      message("C1:1", "Can we plan the launch for May?", hours(-5)),
      message("C1:2", "I would say June", hours(-3), { thread_id: "C1:1" }),
      message("C1:3", "Lunch?", hours(-1)),
      mail("m1", "Launch plan", "First go", hours(-9), "T1"),
      mail("m2", "Re: Launch plan", "Second go", hours(-8), "T1"),
    ]);

    expect(await s.threads.collect(subject("Plan the launch"), signal)).toEqual([
      {
        label: "Related conversation",
        value: "Sam in #plans: I would say June (latest of 2 messages)",
        source_ref: "message:team/message:C1:2",
        observed_at: hours(-3),
      },
      {
        label: "Related conversation",
        value: "Re: Launch plan (latest of 2 messages)",
        source_ref: "email:team/mail:m2",
        observed_at: hours(-8),
      },
    ]);
  });

  it("finds what the work item names by id or address, before what only shares its words", async () => {
    const s = await setup();
    const link = "https://example.com/items/1";
    await s.items.store("team", [
      message("C1:1", "Budget numbers are in", hours(-1)),
      message("C1:2", "ready when you are", hours(-50)),
      message("C1:3", `have a look at ${link}, please`, hours(-60)),
      message("C1:4", `not this one: ${link}2`, hours(-2)),
      message("C1:5", "posted here", hours(-70), { link: "https://chat.example.com/p5" }),
    ]);
    const facts = await s.threads.collect(
      subject(
        "Budget numbers",
        { links: ["team/message:C1:2", "https://chat.example.com/p5"] },
        `About ${link}`,
      ),
      signal,
    );
    expect(facts.map((f) => [f.label, f.source_ref])).toEqual([
      ["Linked conversation", "message:team/message:C1:2"],
      ["Linked conversation", "message:team/message:C1:3"],
      ["Linked conversation", "message:team/message:C1:5"],
      ["Related conversation", "message:team/message:C1:1"],
    ]);
  });

  it("finds thread notes linked either way", async () => {
    const s = await setup();
    s.note("thread", "t1", "By field", { work_item: "w1", last_activity_at: hours(-1) });
    s.note("thread", "t2", "By its link", { links: ["[[launch-w1]]"] });
    s.note("thread", "t3", "By the item's link", { last_activity_at: hours(-2) });
    s.note("thread", "t4", "Another matter", { work_item: "w2" });
    s.note("person", "p1", "Not a thread", { links: ["[[launch-w1]]"] });

    const facts = await s.threads.collect(subject("Launch", {}, "see [[thread-t3]]"), signal);
    expect(facts).toEqual([
      {
        label: "Linked conversation",
        value: "By field",
        source_ref: "note:Notes/thread-t1.md",
        observed_at: hours(-1),
      },
      {
        label: "Linked conversation",
        value: "By the item's link",
        source_ref: "note:Notes/thread-t3.md",
        observed_at: hours(-2),
      },
      {
        label: "Linked conversation",
        value: "By its link",
        source_ref: "note:Notes/thread-t2.md",
        observed_at: hours(-90),
      },
    ]);
  });

  it("keeps to the five latest, and to connectors with reading on", async () => {
    const s = await setup();
    await s.items.store(
      "team",
      Array.from({ length: 8 }, (_, i) => message(`C1:${i}`, "launch plan", hours(-i - 1))),
    );
    const about = subject("Launch plan");
    const facts = await s.threads.collect(about, signal);
    expect(facts.map((f) => f.observed_at)).toEqual([1, 2, 3, 4, 5].map((h) => hours(-h)));

    await s.host.configure("team", { capabilities: ["draft"] });
    expect(await s.threads.collect(about, signal)).toEqual([]);
  });

  it("says nothing when nothing fits, and hears of changes until told to stop", async () => {
    const s = await setup();
    let changes = 0;
    const stop = s.threads.watch(() => changes++);
    const stopEvents = s.events.watch(() => changes++);
    await s.items.store("team", [message("C1:1", "hello", hours(-1))]);
    expect(changes).toBe(2);
    expect(await s.threads.collect(subject("Launch plan"), signal)).toEqual([]);
    stop();
    stopEvents();
    await s.items.store("team", [message("C1:2", "again", hours(-1))]);
    expect(changes).toBe(2);
  });
});

describe("events about a work item", () => {
  it("gives the next few, one per series, and the last one that is over", async () => {
    const s = await setup();
    await s.items.store("team", [
      event("a", "Launch plan review", hours(-49), hours(-48)),
      event("b", "Launch plan review", hours(-25), hours(-24)),
      event("c", "Launch plan review", hours(-0.5), hours(0.5)),
      event("d", "Launch plan review", hours(24), hours(25)),
      event("e", "Launch plan party", hours(72), hours(73)),
      event("f", "Dentist", hours(2), hours(3)),
    ]);
    expect(await s.events.collect(subject("Launch plan"), signal)).toEqual([
      {
        label: "Upcoming event",
        value: "Launch plan review",
        source_ref: "event:team/event:c",
        occurs_at: hours(-0.5),
      },
      {
        label: "Upcoming event",
        value: "Launch plan party",
        source_ref: "event:team/event:e",
        occurs_at: hours(72),
      },
      {
        label: "Last event",
        value: "Launch plan review",
        source_ref: "event:team/event:b",
        occurs_at: hours(-25),
      },
    ]);
  });

  it("takes a whole day as one, today's until it ends", async () => {
    const s = await setup();
    await s.items.store("team", [
      event("today", "Launch plan day", day(0), day(1)),
      event("before", "Launch plan eve", day(-1), day(0)),
    ]);
    const facts = await s.events.collect(subject("Launch plan"), signal);
    expect(facts.map((f) => [f.label, f.value, f.occurs_at])).toEqual([
      ["Upcoming event", "Launch plan day", day(0)],
      ["Last event", "Launch plan eve", day(-1)],
    ]);
  });

  it("reads event notes, also without an end", async () => {
    const s = await setup();
    s.note("event", "e1", "Kickoff", { starts_at: hours(-0.5), links: ["w1"] });
    s.note("event", "e2", "Offsite", { starts_at: day(0), links: ["w1"] });
    s.note("event", "e3", "First call", { starts_at: hours(-2), links: ["w1"] });
    s.note("event", "e4", "No time", { links: ["w1"] });
    const facts = await s.events.collect(subject("Launch"), signal);
    expect(facts.map((f) => [f.label, f.value, f.source_ref])).toEqual([
      ["Upcoming event", "Offsite", "note:Notes/event-e2.md"],
      ["Upcoming event", "Kickoff", "note:Notes/event-e1.md"],
      ["Last event", "First call", "note:Notes/event-e3.md"],
    ]);
  });
});
