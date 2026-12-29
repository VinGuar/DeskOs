import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PasteConnector } from "@deskos/connector-paste";
import { EventBus, PackCatalog } from "@deskos/core";
import { FakeClock, FakeConnector, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import type { BuiltConnector, ConnectorFactory } from "./connectors.ts";
import { ServerValues } from "./server-values.ts";
import { OWNER, WorkspaceRuntime } from "./workspace-runtime.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const MINUTE = 60_000;
const WAIT = { timeout: 10_000 };
const mail = { id: "mail", kind: "email", provider: "fake" };
const message = (n: number) => ({ source_id: `m/${n}`, kind: "email.message", data: { n } });
const messages = (count: number) => Array.from({ length: count }, (_, i) => message(i));

/** A workspace with one scripted mailbox, on a clock that only moves when told. */
function setup(count = 3, built: Partial<BuiltConnector> = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock();
  const keychain = new FakeKeychain();
  const errors: string[] = [];
  const folder = path.join(t.dir, "side");
  const source = new FakeConnector({ id: "mail", kind: "email", items: messages(count) });
  const fake: ConnectorFactory = () => ({ connector: source, ...built });
  const paste: ConnectorFactory = ({ id }, { stateDir }) => {
    const connector = new PasteConnector({ id, kind: "email", stateDir, clock });
    return { connector, auth: "none", pastes: connector };
  };
  const open = async (connectors: object[] = [mail], more: { paused?: boolean } = {}) => {
    const w = await WorkspaceRuntime.open({
      config: {
        id: "side",
        name: "Side",
        type: "side-project",
        path: folder,
        connectors: connectors as (typeof mail)[],
      },
      catalog: new PackCatalog([]),
      keychain,
      bus: new EventBus({ clock }),
      clock,
      connectorProviders: new Map([
        ["fake", fake],
        ["paste", paste],
      ]),
      onError: (err) => errors.push(String(err)),
      ...more,
    });
    let closed = false;
    const close = async () => {
      if (!closed) await w.close(0);
      closed = true;
    };
    cleanups.push(close);
    const stored = async (id = "mail") => (await w.synced.list(id)).length;
    /** Moves the clock and waits for what that started. */
    const later = async (minutes: number) => {
      await clock.tick(minutes * MINUTE);
      await w.scheduler.idle();
    };
    return { w, close, stored, later };
  };
  const reads = () => source.calls.filter((c) => c.op === "read").length;
  return { folder, source, errors, open, reads, clock };
}

describe("syncs on a schedule", () => {
  it("reads a connector when it is new, then on its interval, also after a restart", async () => {
    const { source, open, reads, errors } = setup();
    const first = await open();
    await first.w.scheduler.idle();
    expect(await first.stored()).toBe(3);
    await first.close();

    const { w, stored, later } = await open();
    await w.scheduler.idle();
    expect(reads()).toBe(1);
    source.items.push(message(3));
    await later(14);
    expect(reads()).toBe(1);
    await later(1);
    expect(reads()).toBe(2);
    expect(await stored()).toBe(4);
    expect(errors).toEqual([]);
  });

  it("goes on at once with what one sync left", async () => {
    const { source, open, reads } = setup(120);
    source.pageSize = 1;
    const { w, stored } = await open();
    await w.scheduler.idle();
    expect(reads()).toBe(120);
    expect(await stored()).toBe(120);
  });

  it("does not hurry a server that never comes to an end", async () => {
    const slot = { get: async () => null, set: async () => {}, delete: async () => {} };
    const server = { values: new ServerValues([], slot), stop: () => {}, end: async () => {} };
    const { source, open, reads } = setup(120, { server });
    source.pageSize = 1;
    const { w, later } = await open();
    await w.scheduler.idle();
    expect(reads()).toBe(50);
    await later(15);
    expect(reads()).toBe(100);
  });

  it("schedules only what may be read, and forgets the schedule of the rest", async () => {
    const { open, reads, errors } = setup();
    const first = await open();
    await first.w.scheduler.idle();
    const syncs = (w: typeof first.w) =>
      w.scheduler.list().filter((t) => t.kind === "connector.sync");
    expect(syncs(first.w)).toHaveLength(1);
    // The purge runs whatever is read: items stay after a connector is turned off.
    expect(first.w.scheduler.get("connector-purge")).toBeDefined();
    await first.close();
    for (const connectors of [
      [{ ...mail, enabled: false }],
      [{ ...mail, capabilities: ["draft"] }],
      [],
    ]) {
      const { w, close, later } = await open(connectors);
      await later(60);
      expect(syncs(w)).toEqual([]);
      expect(w.scheduler.get("connector-purge") === undefined).toBe(connectors.length === 0);
      await w.setConnectorToken("mail", "t", OWNER);
      await w.scheduler.idle();
      await close();
    }
    expect(reads()).toBe(1);
    expect(errors).toEqual([]);
  });
});

describe("what the owner is told", () => {
  it("says how it went, how much is kept, and when it is read next", async () => {
    const { open } = setup();
    const { w, later } = await open();
    await w.scheduler.idle();
    const first = await w.syncStatus("mail");
    expect(first).toMatchObject({ every_minutes: 15, running: false, more: false, error: null });
    expect(first.items).toBe(3);
    expect(Date.parse(first.next_at ?? "") - Date.parse(first.last_ok_at ?? "")).toBe(15 * MINUTE);
    await later(15);
    const second = await w.syncStatus("mail");
    expect(Date.parse(second.last_ok_at ?? "")).toBe(Date.parse(first.next_at ?? ""));
  });

  it("names the first sync that asks the source again, not one that only waits", async () => {
    const { source, open, reads } = setup();
    source.failNext("read", "unauthorized");
    const { w, later } = await open();
    await w.scheduler.idle();
    const { next_at, error, last_ok_at } = await w.syncStatus("mail");
    expect(last_ok_at).toBeNull();
    const next = Date.parse(next_at ?? "");
    const retry = Date.parse(error?.retry_at ?? "");
    expect(next).toBeGreaterThanOrEqual(retry);
    expect(next - retry).toBeLessThan(15 * MINUTE);
    // Step by step: a jump would run the early ones at the time it ends.
    const runs = (next - Date.parse(error?.at ?? "")) / (15 * MINUTE);
    for (let i = 1; i < runs; i++) await later(15);
    expect(reads()).toBe(1);
    await later(15);
    expect(reads()).toBe(2);
  });

  it("has nothing to say about one that is not read, and does not sync it", async () => {
    const { open, reads } = setup();
    const { w } = await open([{ ...mail, enabled: false }]);
    expect(await w.syncStatus("mail")).toEqual({
      every_minutes: null,
      next_at: null,
      running: false,
      last_ok_at: null,
      more: false,
      error: null,
      items: 0,
    });
    expect(await w.syncNow("mail")).toBe(false);
    expect(reads()).toBe(0);
  });

  it("keeps what the connector says it left out, which a read cannot tell", async () => {
    const { source, open } = setup();
    source.healthReport = { status: "degraded", message: "one folder cannot be read" };
    const { w } = await open();
    await w.scheduler.idle();
    expect((await w.syncStatus("mail")).error).toBeNull();
    expect(w.connectors.get("mail")?.health).toMatchObject({
      status: "degraded",
      message: "one folder cannot be read",
    });
  });

  it("does not let that question hold up the kill switch", async () => {
    const { source, open } = setup();
    source.failNext("health", "hang");
    const { w } = await open();
    await expect.poll(() => source.calls.some((c) => c.op === "health"), WAIT).toBe(true);
    await w.pause();
    expect(w.scheduler.paused).toBe(true);
    expect(await w.synced.count("mail")).toBe(3);
  });

  it("says that a sync runs", async () => {
    const { source, open, reads } = setup();
    source.failNext("read", "hang");
    const { w } = await open();
    await expect.poll(reads, WAIT).toBe(1);
    expect((await w.syncStatus("mail")).running).toBe(true);
    await w.pause();
    expect((await w.syncStatus("mail")).running).toBe(false);
  });
});

describe("the kill switch", () => {
  it("stops a sync that runs, and nothing is read until it is off", async () => {
    const { source, open, reads } = setup();
    source.failNext("read", "hang");
    const { w, stored, later } = await open();
    await expect.poll(reads, WAIT).toBe(1);
    await w.pause();
    // Being stopped is no failure of the source.
    expect(await w.sync.state("mail")).toBeUndefined();
    expect(w.connectors.get("mail")?.health.status).toBe("unknown");
    await later(60);
    await w.setConnectorToken("mail", "t", OWNER);
    await w.scheduler.idle();
    expect(reads()).toBe(1);
    expect(await stored()).toBe(0);
    w.resume();
    await w.scheduler.idle();
    expect(await stored()).toBe(3);
  });

  it("holds when the workspace opens with it on", async () => {
    const { open, reads } = setup();
    const { w, later } = await open([mail], { paused: true });
    await later(60);
    expect(reads()).toBe(0);
    w.resume();
    await w.scheduler.idle();
    expect(reads()).toBe(1);
  });
});

describe("purging what somebody wrote", () => {
  it("once a day deletes it from items older than 90 days, and keeps the rest", async () => {
    const { source, open, clock } = setup(0);
    const DAY = 24 * 60 * MINUTE;
    source.items.push({
      source_id: "m/old",
      kind: "email.message",
      data: { subject: "kept", text: "the body" },
      raw: ["text"],
    });
    const { w } = await open();
    await w.scheduler.idle();
    expect(w.scheduler.get("connector-purge")?.trigger).toEqual({
      type: "interval",
      every_ms: DAY,
    });
    await w.scheduler.runNow("connector-purge");
    await w.scheduler.idle();
    expect((await w.synced.get("mail", "m/old"))?.data).toMatchObject({ text: "the body" });
    // No timer fires on the jump: only the purge runs.
    clock.setTime(clock.now() + 91 * DAY);
    await w.scheduler.runNow("connector-purge");
    await w.scheduler.idle();
    expect((await w.synced.get("mail", "m/old"))?.data).toEqual({ subject: "kept" });
    const purged = (await w.audit.read()).entries.filter((e) => e.action === "connector.purged");
    expect(purged).toMatchObject([{ target: "mail", data: { items: 1 } }]);
  });
});

describe("connectors gone from the config", () => {
  it("deletes what they brought in when the workspace opens, and keeps pastes", async () => {
    const { folder, open } = setup();
    const notes = { id: "notes", kind: "email", provider: "paste" };
    const first = await open([mail, notes]);
    await first.w.scheduler.idle();
    await first.w.addPaste("notes", { text: "typed by the owner" }, OWNER);
    await first.w.scheduler.idle();
    expect(await first.stored("notes")).toBe(1);
    const memory = path.join(folder, ".deskos", "connectors", "mail");
    mkdirSync(memory, { recursive: true });
    writeFileSync(path.join(memory, "seen.json"), "{}");
    // Only a folder: from a connector that was never synced.
    mkdirSync(path.join(folder, ".deskos", "connectors", "old"), { recursive: true });
    await first.close();
    const again = await open([]);
    expect(await again.stored("mail")).toBe(0);
    expect(await again.w.sync.state("mail")).toBeUndefined();
    expect(existsSync(memory)).toBe(false);
    expect(existsSync(path.join(folder, ".deskos", "connectors", "old"))).toBe(false);
    // What the owner typed in cannot be read again from anywhere.
    expect(await again.stored("notes")).toBe(0);
    expect(existsSync(path.join(folder, ".deskos", "connectors", "notes"))).toBe(true);
    const forgotten = async (w: typeof again.w) =>
      (await w.audit.read()).entries
        .filter((e) => e.action === "connector.forgotten")
        .map((e) => e.target)
        .sort();
    expect(await forgotten(again.w)).toEqual(["mail", "notes", "old"]);
    await again.close();
    // Nothing is left to forget, so opening again records nothing new.
    const third = await open([]);
    expect(await forgotten(third.w)).toEqual(["mail", "notes", "old"]);
    await third.close();
    const back = await open([mail, notes]);
    await back.w.scheduler.idle();
    expect(await back.stored()).toBe(3);
    expect(await back.stored("notes")).toBe(1);
  });

  it("keeps what a connector with a broken entry brought in", async () => {
    const { open } = setup();
    const first = await open();
    await first.w.scheduler.idle();
    await first.close();
    const again = await open([{ ...mail, provider: "no-such-provider" }]);
    expect(await again.stored()).toBe(3);
  });
});

describe("connecting and disconnecting", () => {
  it("a new token does not sit out the wait after a refusal", async () => {
    const { source, open, reads } = setup();
    source.failNext("read", "unauthorized");
    const { w, stored, later } = await open();
    await w.scheduler.idle();
    expect(await w.sync.state("mail")).toMatchObject({ error: { kind: "unauthorized" } });
    await later(15);
    expect(reads()).toBe(1);
    await w.setConnectorToken("mail", "t", OWNER);
    await w.scheduler.idle();
    expect(await stored()).toBe(3);
    expect(await w.sync.state("mail")).toMatchObject({ error: null });
  });

  it("removing the token deletes what came in, another token does not", async () => {
    const { source, folder, open, reads } = setup();
    const { w, stored } = await open();
    await w.setConnectorToken("mail", "one", OWNER);
    await w.scheduler.idle();
    const memory = path.join(folder, ".deskos", "connectors", "mail");
    mkdirSync(memory, { recursive: true });
    writeFileSync(path.join(memory, "seen.json"), "{}");
    await w.setConnectorToken("mail", "two", OWNER);
    await w.scheduler.idle();
    expect(await stored()).toBe(3);
    expect(source.calls.filter((c) => c.cursor === null)).toHaveLength(1);
    const before = reads();
    await w.setConnectorToken("mail", null, OWNER);
    await w.scheduler.idle();
    expect(await stored()).toBe(0);
    expect(await w.sync.state("mail")).toBeUndefined();
    expect(existsSync(memory)).toBe(false);
    expect(reads()).toBe(before);
  });

  it("another address starts over, the same one does not", async () => {
    const { source, open } = setup(3, { auth: "address" });
    const { w } = await open();
    await w.scheduler.idle();
    const starts = () => source.calls.filter((c) => c.cursor === null).length;
    await w.setConnectorToken("mail", "one", OWNER);
    await w.scheduler.idle();
    const before = starts();
    await w.setConnectorToken("mail", "one", OWNER);
    await w.scheduler.idle();
    expect(starts()).toBe(before);
    source.items.splice(0, 2);
    await w.setConnectorToken("mail", "two", OWNER);
    await w.scheduler.idle();
    expect(starts()).toBe(before + 1);
    expect(await w.synced.list("mail")).toMatchObject([{ source_id: "m/2" }]);
  });

  it("syncs a paste when it is added and when it is removed", async () => {
    const { open } = setup();
    const { w, stored } = await open([{ id: "notes", kind: "email", provider: "paste" }]);
    await w.scheduler.idle();
    const added = await w.addPaste("notes", { text: "Hello there" }, OWNER);
    await w.scheduler.idle();
    expect(await stored("notes")).toBe(1);
    await w.removePaste("notes", added?.paste.id ?? "", OWNER);
    await w.scheduler.idle();
    expect(await stored("notes")).toBe(0);
  });
});

describe("closing", () => {
  it("ends a sync before the server it reads from, and goes on next time", async () => {
    const order: string[] = [];
    const slot = { get: async () => null, set: async () => {}, delete: async () => {} };
    const end = async () => void order.push("server ended");
    const server = { values: new ServerValues([], slot), stop: () => {}, end };
    const { source, open, reads } = setup(3, { server });
    source.failNext("read", "hang");
    const first = await open();
    await expect.poll(reads, WAIT).toBe(1);
    const sync = first.w.sync.sync("mail").then(({ outcome }) => order.push(outcome));
    await first.close();
    await sync;
    expect(order).toEqual(["stopped", "server ended"]);
    expect(await first.w.sync.state("mail")).toBeUndefined();

    const { w, stored } = await open();
    await w.scheduler.idle();
    expect(await stored()).toBe(3);
  });
});
