import path from "node:path";
import { FakeClock, FakeConnector, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLog } from "../audit/audit-log.ts";
import type { RawItem } from "../connectors/connector.ts";
import { ConnectorHost } from "../connectors/connector-host.ts";
import { describeCalendarEvent, describeChatMessage } from "../connectors/describe.ts";
import { SyncedItemStore } from "../connectors/synced-items.ts";
import type { TriageFinding, TriageSignalProvider } from "./findings.ts";
import { TriageList } from "./list.ts";
import { TriageMarks } from "./marks.ts";
import { triageCalendarEvent, triageChatMessage } from "./notes.ts";
import type { TriagePriority } from "./priority.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const NOW = Date.parse("2026-12-29T12:00:00Z");

const message = (id: string, text: string, data: object = {}): RawItem => ({
  source_id: `message:${id}`,
  kind: "chat.message",
  occurred_at: "2026-12-29T09:00:00Z",
  data: { id, from: { id: "U1", name: "Sam" }, channel: "#plans", text, ...data },
});

const invitation = (id: string, at: string): RawItem => ({
  source_id: `event:${id}`,
  kind: "calendar.event",
  occurred_at: at,
  data: {
    id,
    status: "confirmed",
    summary: "Planning",
    start: { dateTime: at },
    end: { dateTime: at },
    attendees: [{ email: "me@example.com", self: true, responseStatus: "needsAction" }],
  },
});

async function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const internalDir = path.join(t.dir, ".deskos");
  const clock = new FakeClock(NOW);
  const host = new ConnectorHost({
    workspaceId: "ws",
    audit: new AuditLog({ internalDir, workspaceId: "ws" }),
    onChange: () => list.connectorsChanged(),
    clock,
  });
  const items = new SyncedItemStore({ internalDir, workspaceId: "ws", clock });
  const state = {
    zone: "America/New_York",
    told: 0,
    signals: [] as { id: string; provider: TriageSignalProvider }[],
    errors: [] as unknown[],
  };
  const list: TriageList = new TriageList({
    items,
    host,
    marks: new TriageMarks({ internalDir, clock }),
    zone: () => state.zone,
    signals: () => state.signals,
    onChange: () => state.told++,
    onError: (err) => state.errors.push(err),
    clock,
  });
  cleanups.push(() => list.close());
  for (const id of ["one", "two"]) {
    const connector = new FakeConnector({ id, kind: "chat", provider: "Chat" });
    Object.assign(connector, {
      describe: (item: RawItem) =>
        item.kind === "calendar.event"
          ? describeCalendarEvent(item, { provider: "Chat" })
          : describeChatMessage(item, { provider: "Chat" }),
      triage: (item: RawItem) =>
        item.kind === "calendar.event" ? triageCalendarEvent(item) : triageChatMessage(item),
    });
    await host.add(connector, {});
  }
  const ids = async () => (await list.read()).map((i) => i.id).sort();
  return { clock, host, items, list, state, ids };
}

describe("TriageList", () => {
  it("follows what is added, changed, removed, and cleared", async () => {
    const { items, list, ids } = await setup();
    expect(await ids()).toEqual([]);
    await items.store("one", [message("a", "Can you look?"), message("b", "Is it done?")]);
    await items.store("two", [message("a", "Lunch?")]);
    expect(await ids()).toEqual(["one/message:a", "one/message:b", "two/message:a"]);

    await items.store("one", [
      message("a", "Can you look today?"),
      { ...message("b", ""), data: { status: "deleted" } },
    ]);
    expect(await ids()).toEqual(["one/message:a", "two/message:a"]);
    expect((await list.read()).find((i) => i.id === "one/message:a")?.ask).toBe(
      "Can you look today?",
    );

    await items.clear("one");
    expect(await ids()).toEqual(["two/message:a"]);
  });

  it("reads from disk only what changed", async () => {
    const { items, ids } = await setup();
    await items.store("one", [message("a", "Can you look?"), message("b", "Is it done?")]);
    await ids();
    const read: string[] = [];
    const { list: all, get } = items;
    items.list = (id) => {
      read.push(id);
      return all.call(items, id);
    };
    items.get = (id, sourceId) => {
      read.push(`${id}/${sourceId}`);
      return get.call(items, id, sourceId);
    };
    await ids();
    expect(read).toEqual([]);
    await items.store("one", [message("b", "Is it done yet?")]);
    await ids();
    expect(read).toEqual(["one/message:b"]);
  });

  it("drops a connector that is turned off or removed, and takes it back", async () => {
    const { host, items, ids } = await setup();
    await items.store("one", [message("a", "Can you look?")]);
    await items.store("two", [message("b", "Is it done?")]);
    expect(await ids()).toHaveLength(2);
    await host.configure("one", { enabled: false });
    expect(await ids()).toEqual(["two/message:b"]);
    await host.configure("one", { enabled: true });
    expect(await ids()).toHaveLength(2);
    await host.remove("two");
    expect(await ids()).toEqual(["one/message:a"]);
  });

  it("lets invitations pass with time, without a change in the store", async () => {
    const { clock, items, ids } = await setup();
    await items.store("one", [invitation("e", "2026-12-29T13:00:00Z")]);
    expect(await ids()).toEqual(["one/event:e"]);
    clock.setTime(NOW + 2 * 3600_000);
    expect(await ids()).toEqual([]);
  });

  it("ranks, and again as a date comes closer", async () => {
    const { clock, items, list } = await setup();
    await items.store("one", [
      message("a", "Can you look by January 8?", { direct: true }),
      message("b", "The plan is up."),
    ]);
    await items.store("two", [message("c", "Is it done?", { direct: true, mentions_me: true })]);
    const order = async () => (await list.read()).map((i) => [i.id, i.priority]);
    expect(await order()).toEqual([
      ["two/message:c", "needs_reply"],
      ["one/message:a", "needs_reply"],
      ["one/message:b", "fyi"],
    ]);
    clock.setTime(Date.parse("2027-01-08T12:00:00Z"));
    expect((await order())[0]).toEqual(["one/message:a", "blocking_someone"]);
  });

  it("reads dates again in a new time zone", async () => {
    const { items, list, state } = await setup();
    await items.store("one", [message("a", "Can you look by tomorrow 5pm?")]);
    const moment = async () => Date.parse((await list.read())[0]?.deadline ?? "");
    const there = await moment();
    state.zone = "America/Los_Angeles";
    expect((await moment()) - there).toBe(3 * 3600_000);
  });

  it("tells once of any number of changes, until the list is read again", async () => {
    const { host, items, list, state } = await setup();
    await list.read();
    state.told = 0;
    await items.store("one", [message("a", "Can you look?")]);
    await items.store("two", [message("b", "Is it done?")]);
    expect(state.told).toBe(1);
    await list.read();
    await items.store("one", [message("a", "Can you look?")]);
    expect(state.told).toBe(1);
    await host.configure("one", { enabled: false });
    expect(state.told).toBe(2);
  });

  it("a change while it reads is told of, and in the next answer", async () => {
    const { items, state, list, ids } = await setup();
    await items.store("one", [message("a", "Can you look?")]);
    state.told = 0;
    const { list: all } = items;
    items.list = async (id) => {
      const stored = await all.call(items, id);
      items.list = all;
      await items.store("one", [message("b", "Is it done?")]);
      return stored;
    };
    await list.read();
    expect(state.told).toBe(1);
    expect(await ids()).toEqual(["one/message:a", "one/message:b"]);
  });

  it("reads everything again after a failure", async () => {
    const { items, list, ids } = await setup();
    await items.store("one", [message("a", "Can you look?")]);
    const { list: all } = items;
    items.list = async () => {
      items.list = all;
      throw new Error("disk");
    };
    await expect(list.read()).rejects.toThrow("disk");
    expect(await ids()).toEqual(["one/message:a"]);
  });

  describe("a mark", () => {
    async function marked() {
      const s = await setup();
      const direct = { direct: true };
      await s.items.store("one", [message("a", "Can you look?", direct)]);
      await s.items.store("two", [message("b", "Is it done?", direct)]);
      const first = (await s.list.read()).find((i) => i.id === "one/message:a");
      const thread = first?.thread ?? "";
      const put = (priority: TriagePriority | null, item = "one/message:a") =>
        s.list.mark({ thread, item, priority });
      const shown = async () => {
        const i = (await s.list.read()).find((i) => i.thread === thread);
        return [i?.priority, i?.by_rules];
      };
      return { ...s, thread, put, shown };
    }

    it("puts its item where the owner says, tells of it, and can be taken back", async () => {
      const { state, put, shown } = await marked();
      state.told = 0;
      expect(await put("noise")).toEqual({
        outcome: "changed",
        priority: "noise",
        was: "needs_reply",
      });
      expect(state.told).toBe(1);
      expect(await shown()).toEqual(["noise", "needs_reply"]);
      expect(await put("noise")).toMatchObject({ outcome: "unchanged", priority: "noise" });
      expect(state.told).toBe(1);
      expect(await put(null)).toEqual({ outcome: "changed", priority: null, was: "needs_reply" });
      expect(state.told).toBe(2);
      expect(await shown()).toEqual(["needs_reply", undefined]);
      expect(await put(null)).toMatchObject({ outcome: "unchanged", priority: null });
    });

    it("goes when the owner puts the item back where the rules have it", async () => {
      const { put, shown } = await marked();
      expect(await put("needs_reply")).toMatchObject({ outcome: "unchanged", priority: null });
      await put("can_wait");
      expect(await put("needs_reply")).toMatchObject({ outcome: "changed", priority: null });
      expect(await shown()).toEqual(["needs_reply", undefined]);
    });

    it("is only for what the owner saw", async () => {
      const { items, list, state, put, shown } = await marked();
      state.told = 0;
      expect(await put("noise", "one/message:z")).toEqual({ outcome: "moved_on" });
      expect(await list.mark({ thread: "one/z", item: "one/message:a", priority: "fyi" })).toEqual({
        outcome: "gone",
      });
      expect(state.told).toBe(0);
      expect(await shown()).toEqual(["needs_reply", undefined]);
      await items.clear("one");
      expect(await put("noise")).toEqual({ outcome: "gone" });
    });

    it("waits its turn: two at once leave the last", async () => {
      const { put, shown } = await marked();
      await Promise.all([put("noise"), put("blocking_someone")]);
      expect(await shown()).toEqual(["blocking_someone", "needs_reply"]);
    });

    it("is forgotten with its connector", async () => {
      const { list, state, put, shown } = await marked();
      await put("noise");
      await list.forget("two");
      expect(await shown()).toEqual(["noise", "needs_reply"]);
      state.told = 0;
      await list.forget("one");
      expect(state.told).toBe(1);
      expect(await shown()).toEqual(["needs_reply", undefined]);
    });
  });
});

describe("what packs found", () => {
  const signal = (find: () => Promise<unknown>) => ({
    id: "garden.pumps",
    provider: { label: "Pumps", find: find as () => Promise<TriageFinding[]> },
  });
  const about = (source_id: string, connector = "one"): TriageFinding => ({
    connector,
    source_id,
    text: "The pump stands still",
    points: 15,
  });

  it("makes an item of what nobody asks about, for as long as the pack says so", async () => {
    const { items, list, state } = await setup();
    // The owner's own message waits on nobody.
    await items.store("one", [message("a", "Filled the pond", { from_me: true })]);
    await list.read();
    state.told = 0;
    state.signals = [signal(async () => [about("message:a")])];
    list.signalsChanged();
    expect(state.told).toBe(1);
    expect(await list.read()).toMatchObject([
      {
        id: "one/message:a",
        thread: "one/message:a",
        priority: "can_wait",
        signals: [],
        reasons: [{ code: "found", text: "The pump stands still", provider: "garden.pumps" }],
        evidence: [{ id: "one/message:a", provider: "Chat" }],
      },
    ]);
    state.signals = [];
    expect((await list.read()).filter((i) => i.found !== undefined)).toEqual([]);
  });

  it("names only what is there and may be read", async () => {
    const { host, items, list, state } = await setup();
    await items.store("one", [message("a", "Filled the pond")]);
    state.signals = [
      signal(async () => [about("message:a"), about("message:gone"), about("message:a", "three")]),
    ];
    expect((await list.read()).map((i) => i.id)).toEqual(["one/message:a"]);
    await host.configure("one", { enabled: false });
    expect(await list.read()).toEqual([]);
    expect(state.errors).toEqual([]);
  });

  it("is there without a pack that fails or gives nonsense", async () => {
    const { items, list, state } = await setup();
    await items.store("one", [message("a", "Is it done?")]);
    state.signals = [
      signal(async () => {
        throw new Error("no luck");
      }),
      signal(async () => "nonsense"),
      signal(async () => [{ ...about("message:a"), points: 1000 }]),
    ];
    const got = await list.read();
    expect(got.map((i) => i.id)).toEqual(["one/message:a"]);
    expect(got[0]).not.toHaveProperty("found");
    expect(state.errors.map((e) => (e as Error).message)).toEqual([
      "no luck",
      "triage signal garden.pumps did not give a list",
      "triage signal garden.pumps gave 1 malformed findings",
    ]);
  });
});
