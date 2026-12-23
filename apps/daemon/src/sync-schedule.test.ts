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
  return { folder, source, errors, open, reads };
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
    expect(first.w.scheduler.list()).toHaveLength(1);
    await first.close();
    for (const connectors of [
      [{ ...mail, enabled: false }],
      [{ ...mail, capabilities: ["draft"] }],
      [],
    ]) {
      const { w, close, later } = await open(connectors);
      await later(60);
      expect(w.scheduler.list()).toEqual([]);
      await w.setConnectorToken("mail", "t", OWNER);
      await w.scheduler.idle();
      await close();
    }
    expect(reads()).toBe(1);
    expect(errors).toEqual([]);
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
