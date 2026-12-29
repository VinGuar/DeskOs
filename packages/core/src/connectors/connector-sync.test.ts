import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FakeClock, FakeConnector, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLog } from "../audit/audit-log.ts";
import { ConnectorFailure, type FetchPage, fetchPageSchema, type RawItem } from "./connector.ts";
import { ConnectorHost } from "./connector-host.ts";
import { ConnectorSync, type ConnectorSyncOptions } from "./connector-sync.ts";
import { isRemoval, SyncedItemStore } from "./synced-items.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const message = (n: number, text = `body ${n}`): RawItem => ({
  source_id: `m/${n}`,
  kind: "email.message",
  data: { text },
});
const gone = (n: number): RawItem => ({
  source_id: `m/${n}`,
  kind: "email.message",
  data: { id: String(n), status: "deleted" },
});
const messages = (count: number) => Array.from({ length: count }, (_, i) => message(i));

async function setup(opts: Partial<ConnectorSyncOptions> = {}, count = 5) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const internalDir = path.join(t.dir, ".deskos");
  const clock = new FakeClock();
  const errors: unknown[] = [];
  const onError = (err: unknown) => void errors.push(err);
  const audit = new AuditLog({ internalDir, workspaceId: "ws-1", clock });
  const host = new ConnectorHost({ workspaceId: "ws-1", audit, clock });
  const mail = new FakeConnector({
    id: "mail",
    kind: "email",
    items: messages(count),
    pageSize: 2,
  });
  await host.add(mail);
  const items = new SyncedItemStore({ internalDir, workspaceId: "ws-1", clock, onError });
  const make = () =>
    new ConnectorSync({ internalDir, host, items, clock, onError, random: () => 1, ...opts });
  const texts = async () =>
    (await items.list("mail")).map((i) => (i.data as { text: string }).text).sort();
  const reads = () => mail.calls.filter((c) => c.op === "read").map((c) => c.cursor);
  return { internalDir, clock, errors, audit, host, mail, items, make, sync: make(), texts, reads };
}

describe("ConnectorSync", () => {
  it("reads every page, then only what is new, also after a restart", async () => {
    const s = await setup();
    expect(await s.sync.sync("mail")).toEqual({
      outcome: "ok",
      pages: 3,
      added: 5,
      changed: 0,
      removed: 0,
    });
    expect(await s.texts()).toHaveLength(5);
    s.mail.items.push(message(5));
    expect(await s.make().sync("mail")).toMatchObject({ outcome: "ok", pages: 1, added: 1 });
    expect(s.reads()).toEqual([null, "2", "4", "5"]);
  });

  it("stops when a source says there is more but its cursor does not move", async () => {
    const s = await setup();
    await s.sync.sync("mail");
    s.mail.fetchSince = async (cursor) => ({ items: [message(9)], next: cursor, more: true });
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "ok", pages: 1, added: 1 });
    expect(await s.sync.state("mail")).toMatchObject({ cursor: "5", more: false });
    expect(String(s.errors[0])).toMatch(/said there was more but kept its cursor/);
  });

  it("takes changes and deletions, and ignores deletions of items it never had", async () => {
    const s = await setup();
    await s.sync.sync("mail");
    s.mail.items.push(message(1, "edited"), gone(2), gone(99), message(3));
    expect(await s.sync.sync("mail")).toMatchObject({ added: 0, changed: 1, removed: 1 });
    expect(await s.texts()).toEqual(["body 0", "body 3", "body 4", "edited"]);
  });

  it("stops at the page limit and goes on from there", async () => {
    const s = await setup({ maxPages: 2 });
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "more", pages: 2, added: 4 });
    expect(await s.sync.state("mail")).toMatchObject({ cursor: "4", more: true });
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "ok", pages: 1, added: 1 });
    expect(await s.sync.state("mail")).toMatchObject({ cursor: "5", more: false });
  });

  it("ends when a page has no cursor, whatever it says about more", async () => {
    const s = await setup();
    s.mail.fetchSince = async (): Promise<FetchPage> => ({
      items: [message(1)],
      next: null,
      more: true,
    });
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "ok", pages: 1 });
  });

  it("keeps finished pages when a later one fails, and waits longer each time", async () => {
    const s = await setup();
    const read = s.mail.fetchSince.bind(s.mail);
    s.mail.fetchSince = (cursor, signal) => {
      if (cursor === "2") s.mail.failNext("read", "error");
      return read(cursor, signal);
    };
    const start = s.clock.now();
    const at = (ms: number) => new Date(start + ms).toISOString();
    expect(await s.sync.sync("mail")).toMatchObject({
      outcome: "failed",
      pages: 1,
      added: 2,
      retryAt: at(30_000),
    });
    expect(await s.sync.state("mail")).toMatchObject({
      cursor: "2",
      failures: 1,
      error: { kind: "error", message: "source is down" },
    });
    // Nothing is asked before its time, also after a restart.
    s.clock.setTime(start + 29_999);
    expect(await s.make().sync("mail")).toMatchObject({ outcome: "waiting", retryAt: at(30_000) });
    expect(s.reads()).toHaveLength(2);
    s.clock.setTime(start + 30_000);
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "failed", retryAt: at(90_000) });
    s.mail.fetchSince = read;
    expect(await s.sync.sync("mail", { now: true })).toMatchObject({ outcome: "ok", added: 3 });
    expect(await s.sync.state("mail")).toMatchObject({ failures: 0, error: null });
    // The source being down is not a fault here.
    expect(s.errors).toEqual([]);
  });

  it("spreads retries out, and never waits more than an hour by itself", async () => {
    const waits: number[] = [];
    for (const random of [0, 0.5]) {
      const s = await setup({ random: () => random });
      s.mail.failAlways("read", "error");
      const { retryAt } = await s.sync.sync("mail");
      waits.push(Date.parse(retryAt ?? "") - s.clock.now());
    }
    expect(waits).toEqual([15_000, 22_500]);
    const s = await setup();
    s.mail.failAlways("read", "error");
    let last: string | undefined;
    for (let i = 0; i < 12; i++) last = (await s.sync.sync("mail", { now: true })).retryAt;
    expect(Date.parse(last ?? "") - s.clock.now()).toBe(3_600_000);
  });

  it("does not hurry a source that asked to wait", async () => {
    const s = await setup({ random: () => 0 });
    s.mail.failNext("read", "rate_limited");
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "failed" });
    // The source asked for 30 s, the backoff alone would be 15.
    s.clock.setTime(s.clock.now() + 29_999);
    expect(await s.sync.sync("mail", { now: true })).toMatchObject({ outcome: "waiting" });
    s.clock.setTime(s.clock.now() + 1);
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "ok" });
  });

  it("asks rarely after a refusal, and at once when told that it is fixed", async () => {
    const s = await setup();
    s.mail.failNext("read", "unauthorized");
    const { retryAt } = await s.sync.sync("mail");
    expect(Date.parse(retryAt ?? "") - s.clock.now()).toBe(3_600_000);
    expect(await s.sync.state("mail")).toMatchObject({ error: { kind: "unauthorized" } });
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "waiting" });
    expect(await s.sync.sync("mail", { now: true })).toMatchObject({ outcome: "ok", added: 5 });
  });

  it("does not wait for a time written down by a clock that was far ahead", async () => {
    const s = await setup();
    s.mail.failNext("read", "error");
    await s.sync.sync("mail");
    s.clock.setTime(s.clock.now() - 48 * 3_600_000);
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "ok" });
  });

  it("does not move on when items cannot be stored", async () => {
    const s = await setup();
    const store = s.items.store.bind(s.items);
    s.items.store = () => Promise.reject(new Error("disk full"));
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "failed", pages: 0 });
    expect(await s.sync.state("mail")).toMatchObject({ cursor: null, failures: 1 });
    expect(s.errors).toEqual([new Error("disk full")]);
    s.items.store = store;
    expect(await s.sync.sync("mail", { now: true })).toMatchObject({ outcome: "ok", added: 5 });
  });

  it("still waits when not even the failure can be saved", async () => {
    const s = await setup();
    s.mail.fetchSince = async () => {
      // A file where the folder should be. Only now: systems differ on reading below a file.
      writeFileSync(path.join(s.internalDir, "sync"), "");
      throw new ConnectorFailure("error", "source is down");
    };
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "failed" });
    expect(s.errors).toHaveLength(1);
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "waiting" });
  });

  it("stops in the middle of a read without counting it as a failure", async () => {
    const s = await setup();
    s.mail.failNext("read", "hang");
    const stop = new AbortController();
    const running = s.sync.sync("mail", { signal: stop.signal });
    await expect.poll(() => s.reads().length, { timeout: 10_000 }).toBe(1);
    // A second caller gets the same run.
    expect(s.sync.sync("mail")).toBe(running);
    stop.abort();
    expect(await running).toMatchObject({ outcome: "stopped", pages: 0 });
    expect(await s.sync.state("mail")).toBeUndefined();
    expect(s.host.get("mail")?.health.status).toBe("unknown");
    expect(await s.sync.sync("mail", { signal: AbortSignal.abort() })).toMatchObject({
      outcome: "stopped",
    });
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "ok", added: 5 });
  });

  it("forgets: stops what runs, deletes the items, starts over", async () => {
    const s = await setup();
    await s.sync.sync("mail");
    s.mail.failNext("read", "hang");
    const running = s.sync.sync("mail");
    await expect.poll(() => s.reads().length, { timeout: 10_000 }).toBe(4);
    await s.sync.forget("mail");
    expect(await running).toMatchObject({ outcome: "stopped" });
    expect(await s.texts()).toEqual([]);
    expect(await s.sync.state("mail")).toBeUndefined();
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "ok", added: 5 });
    await s.sync.forget("never-synced");
  });

  it("forgets for good, also when deleting failed: the next sync deletes first", async () => {
    const s = await setup();
    await s.sync.sync("mail");
    const clear = s.items.clear.bind(s.items);
    s.items.clear = async () => {
      throw new Error("a file is open");
    };
    await expect(s.sync.forget("mail")).rejects.toThrow("a file is open");
    s.items.clear = clear;
    // Another account now: what the old one had must not stay.
    s.mail.items.splice(0, s.mail.items.length, message(7, "new account"));
    expect(await s.make().sync("mail")).toMatchObject({ outcome: "ok", added: 1 });
    expect(await s.texts()).toEqual(["new account"]);
  });

  it("deletes what else a connector kept while no sync of it can run", async () => {
    const s = await setup();
    await s.sync.sync("mail");
    let running: Promise<unknown> | undefined;
    let readsDuring = -1;
    await s.sync.forget("mail", async () => {
      // A sync asked for now waits until this is done.
      const before = s.reads().length;
      running = s.sync.sync("mail");
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      readsDuring = s.reads().length - before;
    });
    expect(readsDuring).toBe(0);
    expect(await running).toMatchObject({ outcome: "ok", added: 5 });
  });

  it("names every connector it holds something of, also one no longer added", async () => {
    const s = await setup();
    expect(await s.sync.known()).toEqual([]);
    await s.sync.sync("mail");
    await s.host.remove("mail");
    writeFileSync(path.join(s.internalDir, "synced", "not a connector"), "");
    expect(await s.sync.known()).toEqual(["mail"]);
    await s.sync.forget("mail");
    expect(await s.sync.known()).toEqual([]);
  });

  it("asks nothing of a connector that may not read, and rejects an unknown one", async () => {
    const s = await setup();
    await s.host.configure("mail", { enabled: false });
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "off" });
    await s.host.configure("mail", { capabilities: ["draft"] });
    expect(await s.sync.sync("mail")).toMatchObject({ outcome: "off" });
    expect(s.reads()).toEqual([]);
    await expect(s.sync.sync("nope")).rejects.toMatchObject({ code: "not_found" });
  });

  it("starts over when its state is broken or from another workspace", async () => {
    const s = await setup();
    await s.sync.sync("mail");
    const file = path.join(s.internalDir, "sync", "mail.json");
    const state = await s.sync.state("mail");
    for (const text of ["{", JSON.stringify({ ...state, workspace_id: "ws-2" })]) {
      writeFileSync(file, text);
      const again = await s.make().sync("mail");
      expect(again).toMatchObject({ outcome: "ok", pages: 3, added: 0, changed: 0 });
    }
    expect(s.errors).toHaveLength(2);
  });

  it("refuses parts of another workspace and a page limit of nothing", async () => {
    const s = await setup();
    const items = new SyncedItemStore({ internalDir: s.internalDir, workspaceId: "ws-2" });
    const { internalDir, host } = s;
    expect(() => new ConnectorSync({ internalDir, host, items })).toThrow("another workspace");
    expect(() => new ConnectorSync({ internalDir, host, items: s.items, maxPages: 0 })).toThrow(
      "maxPages",
    );
  });
});

describe("SyncedItemStore", () => {
  it("keeps the last word of a page, and when an item was first seen", async () => {
    const s = await setup();
    const first = new Date(s.clock.now()).toISOString();
    await s.items.store("mail", [message(1), message(2), gone(2), message(1, "newer")]);
    s.clock.setTime(s.clock.now() + 1000);
    await s.items.store("mail", [message(1, "newest")]);
    expect(await s.texts()).toEqual(["newest"]);
    expect(await s.items.get("mail", "m/1")).toMatchObject({
      source_id: "m/1",
      source: "mail",
      workspace_id: "ws-1",
      created_at: first,
      updated_at: new Date(s.clock.now()).toISOString(),
    });
    expect(await s.items.get("mail", "m/2")).toBeUndefined();
  });

  it("counts an item without data, or with fields left undefined, as unchanged", async () => {
    const s = await setup();
    const odd: RawItem[] = [
      { source_id: "a", kind: "x", data: undefined },
      { source_id: "b", kind: "x", data: { one: 1, two: undefined } },
    ];
    expect(await s.items.store("mail", odd)).toMatchObject({ added: 2 });
    expect(await s.items.store("mail", odd)).toMatchObject({ added: 0, unchanged: 2 });
  });

  it("replaces broken records and leaves them out until then", async () => {
    const s = await setup();
    await s.items.store("mail", messages(2));
    const dir = path.join(s.internalDir, "synced", "mail");
    writeFileSync(path.join(dir, readdirSync(dir)[0] as string), "{");
    expect(await s.texts()).toHaveLength(1);
    expect(s.errors).toHaveLength(1);
    expect(await s.items.store("mail", messages(2))).toMatchObject({ added: 1, unchanged: 1 });
    expect(await s.texts()).toEqual(["body 0", "body 1"]);
  });

  it("keeps connectors apart and takes no paths as ids", async () => {
    const s = await setup();
    await s.items.store("mail", [message(1)]);
    expect(await s.items.list("other")).toEqual([]);
    await s.items.clear("other");
    expect(await s.texts()).toHaveLength(1);
    await expect(s.items.clear("../mail")).rejects.toThrow("invalid connector id");
  });

  it("knows a removal from an item that was merely called off", () => {
    const item = (kind: string, data: unknown) => isRemoval({ kind, data });
    expect(item("docs.document", { status: "deleted" })).toBe(true);
    expect(item("calendar.event", { status: "cancelled" })).toBe(true);
    expect(item("task.run", { status: "cancelled" })).toBe(false);
    expect(item("email.message", { text: "deleted" })).toBe(false);
    expect(item("email.message", null)).toBe(false);
    expect(item("email.message", "deleted")).toBe(false);
  });
});

describe("complete listings", () => {
  /** A connector that hands out the pages it is given, one per read, then nothing new. */
  class Scripted extends FakeConnector {
    readonly pages: Partial<FetchPage>[] = [];
    override async fetchSince(cursor: string | null): Promise<FetchPage> {
      this.calls.push({ op: "read", cursor });
      const page = this.pages.shift() ?? {};
      return {
        items: [],
        ...page,
        next: String(Number(cursor ?? 0) + 1),
        more: this.pages.length > 0,
      };
    }
  }

  const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
  const item = (id: string, day?: number): RawItem => ({
    source_id: id,
    kind: "calendar.event",
    ...(day === undefined ? {} : { occurred_at: at(day) }),
    data: { text: id },
  });
  type L = { prefix?: string; mark: string; first?: boolean; last?: boolean } & {
    from?: string;
    to?: string;
  };
  const listing = ({ prefix = "a:", first = false, last = false, ...rest }: L) => ({
    prefix,
    first,
    last,
    ...rest,
  });

  async function scripted() {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, ".deskos");
    const clock = new FakeClock();
    const audit = new AuditLog({ internalDir, workspaceId: "ws-1", clock });
    const host = new ConnectorHost({ workspaceId: "ws-1", audit, clock });
    const cal = new Scripted({ id: "cal", kind: "calendar" });
    await host.add(cal);
    const items = new SyncedItemStore({ internalDir, workspaceId: "ws-1", clock });
    const make = () => new ConnectorSync({ internalDir, host, items, clock, random: () => 1 });
    const sync = make();
    /** Hands these pages out in one sync. */
    const run = async (...pages: Partial<FetchPage>[]) => {
      cal.pages.push(...pages);
      return sync.sync("cal");
    };
    const ids = async () => (await items.list("cal")).map((i) => i.source_id).sort();
    return { internalDir, run, ids, sync, make, cal };
  }

  it("deletes what a listing did not name, at its last page only", async () => {
    const s = await scripted();
    await s.run({ items: [item("a:1"), item("a:2"), item("a:3"), item("b:1")] });
    const first = await s.run({
      items: [item("a:1")],
      listings: [listing({ mark: "two", first: true })],
    });
    expect(first.removed).toBe(0);
    expect(await s.ids()).toEqual(["a:1", "a:2", "a:3", "b:1"]);
    const last = await s.run({
      items: [item("a:3")],
      listings: [listing({ mark: "two", last: true })],
    });
    expect(last.removed).toBe(1);
    expect(await s.ids()).toEqual(["a:1", "a:3", "b:1"]);
  });

  it("goes on with a listing after a restart", async () => {
    const s = await scripted();
    await s.run({ items: [item("a:1"), item("a:2")] });
    await s.run({ items: [item("a:1")], listings: [listing({ mark: "m", first: true })] });
    s.cal.pages.push({ items: [], listings: [listing({ mark: "m", last: true })] });
    await s.make().sync("cal");
    expect(await s.ids()).toEqual(["a:1"]);
  });

  it("keeps an item a page of changes named in the middle of a listing", async () => {
    const s = await scripted();
    await s.run(
      { items: [item("a:1"), item("a:2")], listings: [listing({ mark: "m", first: true })] },
      { items: [{ ...item("a:2"), data: { text: "changed" } }] },
      { items: [item("a:3")], listings: [listing({ mark: "m", last: true })] },
    );
    expect(await s.ids()).toEqual(["a:1", "a:2", "a:3"]);
  });

  it("deletes nothing more when the last page comes again, as after a cut", async () => {
    const s = await scripted();
    const last = {
      items: [item("a:1")],
      listings: [listing({ mark: "m", first: true, last: true })],
    };
    await s.run(last);
    await s.run({ items: [item("a:9")] });
    expect((await s.run(last)).removed).toBe(0);
    expect(await s.ids()).toEqual(["a:1", "a:9"]);
  });

  it("deletes nothing for a listing whose first page it did not see", async () => {
    const s = await scripted();
    await s.run({ items: [item("a:1"), item("a:2")] });
    await s.run({ items: [], listings: [listing({ mark: "new", last: true })] });
    // Another mark's page does not go on with the one under way.
    await s.run({ items: [], listings: [listing({ mark: "x", first: true })] });
    await s.run({ items: [], listings: [listing({ mark: "y", last: true })] });
    expect(await s.ids()).toEqual(["a:1", "a:2"]);
  });

  it("an empty listing of one page deletes everything under its prefix", async () => {
    const s = await scripted();
    await s.run({ items: [item("a:1"), item("a:2"), item("ab:1"), item("b:1")] });
    const done = await s.run({
      items: [],
      listings: [listing({ mark: "gone", first: true, last: true })],
    });
    expect(done.removed).toBe(2);
    expect(await s.ids()).toEqual(["ab:1", "b:1"]);
  });

  it("keeps what lies outside the first page's window, and items without a time", async () => {
    const s = await scripted();
    await s.run({ items: [item("a:1", 1), item("a:5", 5), item("a:9", 9), item("a:x")] });
    await s.run(
      { items: [], listings: [listing({ mark: "m", first: true, from: at(3), to: at(9) })] },
      // Later pages cannot move the window.
      { items: [], listings: [listing({ mark: "m", last: true, from: at(1), to: at(20) })] },
    );
    expect(await s.ids()).toEqual(["a:1", "a:9", "a:x"]);
  });

  it("leaves a longer prefix to its own listing", async () => {
    const s = await scripted();
    await s.run({ items: [item("a:1"), item("a:b:1")] });
    await s.run({ items: [], listings: [listing({ prefix: "a:b:", mark: "m", first: true })] });
    await s.run({ items: [], listings: [listing({ mark: "m", first: true, last: true })] });
    expect(await s.ids()).toEqual(["a:b:1"]);
  });

  it("forgetting drops the listings under way", async () => {
    const s = await scripted();
    await s.run({ items: [item("a:1")], listings: [listing({ mark: "m", first: true })] });
    await s.sync.forget("cal");
    expect(readdirSync(path.join(s.internalDir, "listings"))).toEqual([]);
    await s.run({ items: [item("a:2")] });
    await s.run({ items: [], listings: [listing({ mark: "m", last: true })] });
    expect(await s.ids()).toEqual(["a:2"]);
  });

  it("refuses prefixes without a separator, and overlapping listings on one page", () => {
    const page = (...prefixes: string[]) =>
      fetchPageSchema.safeParse({
        items: [],
        next: null,
        listings: prefixes.map((prefix) => listing({ prefix, mark: "m" })),
      }).success;
    expect(page("a:", "b/")).toBe(true);
    expect(page("a")).toBe(false);
    expect(page("a:", "a:b:")).toBe(false);
    expect(page("a:", "a:")).toBe(false);
  });
});

describe("purging what somebody wrote", () => {
  const DAY = 86_400_000;
  async function stored() {
    const s = await setup({}, 0);
    const at = (days: number) => new Date(s.clock.now() + days * DAY).toISOString();
    const item = (id: string, occurred?: number, raw = ["text"]): RawItem => ({
      source_id: id,
      kind: "email.message",
      ...(occurred === undefined ? {} : { occurred_at: at(occurred) }),
      data: { id, subject: `about ${id}`, text: `body of ${id}` },
      raw,
    });
    const data = async (id: string) => (await s.items.get("mail", id))?.data;
    return { ...s, item, data };
  }

  it("deletes the raw keys of old items and keeps the rest", async () => {
    const s = await stored();
    s.mail.items.push(
      s.item("old", -100),
      s.item("soon", 50),
      s.item("no-time"),
      s.item("nothing-raw", -100, []),
    );
    await s.sync.sync("mail");
    s.clock.advance(40 * DAY);
    expect(await s.sync.purge("mail", 90 * DAY)).toBe(0);
    s.clock.advance(60 * DAY);
    expect(await s.sync.purge("mail", 90 * DAY)).toBe(2);
    expect(await s.data("old")).toEqual({ id: "old", subject: "about old" });
    expect(await s.data("no-time")).toEqual({ id: "no-time", subject: "about no-time" });
    // An event 50 days on was 50 days ago: not yet.
    expect(await s.data("soon")).toMatchObject({ text: "body of soon" });
    expect(await s.data("nothing-raw")).toMatchObject({ text: "body of nothing-raw" });
    expect((await s.items.get("mail", "old"))?.purged_at).toBe(
      new Date(s.clock.now()).toISOString(),
    );
    expect(await s.sync.purge("mail", 90 * DAY)).toBe(0);
  });

  it("an old item stored today stays whole for the period, and comes back whole when handed over", async () => {
    const s = await stored();
    s.mail.items.push(s.item("imported", -400));
    await s.sync.sync("mail");
    expect(await s.sync.purge("mail", 90 * DAY)).toBe(0);
    s.clock.advance(91 * DAY);
    expect(await s.sync.purge("mail", 90 * DAY)).toBe(1);
    // The source hands it over again, say after its cursor was lost.
    s.mail.items.push(s.item("imported", -400));
    await s.sync.sync("mail");
    expect(await s.data("imported")).toMatchObject({ text: "body of imported" });
    expect((await s.items.get("mail", "imported"))?.purged_at).toBeUndefined();
  });
});
