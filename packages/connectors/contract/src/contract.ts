import {
  AuditLog,
  type Connector,
  ConnectorError,
  ConnectorFailure,
  ConnectorHost,
  type FetchPage,
  validateConnector,
} from "@deskos/core";
import { afterEach, describe, expect, it } from "vitest";
import type { Fault } from "./faulty-fetch.ts";

/**
 * One connector on its scripted service, as `connectorContract` needs it.
 * Each test makes a new one.
 */
export interface ContractWorld {
  readonly connector: Connector;
  /** The workspace's `.deskos` folder, for the audit log. Removed by `cleanup`. */
  readonly internalDir: string;
  /** Puts something new at the source, so that the next read has an item it never had. */
  add(): void | Promise<void>;
  /** Every request fails this way from now on. Absent for a connector that asks no service. */
  fail?: (fault: Fault | null) => void;
  /** Moves the connector's clock on: a rate limit is kept until its wait is over. */
  advance?(ms: number): void;
  /** What the connector signs in with. No message may quote it. */
  readonly secret?: string;
  /** Faults this service cannot have, with the reason. */
  readonly skip?: Partial<Record<Fault, string>>;
  cleanup?(): void | Promise<void>;
}

/** Time between two syncs in the reading test. */
const BETWEEN_SYNCS_MS = 10 * 60_000;
/** Calls of one read to its end. Some connectors read in rounds of many calls. */
const MAX_CALLS = 60;

/**
 * The connector contract (M4-T08). Every connector's tests call this with a
 * factory, so all of them answer the same suite: reading to the end and
 * nothing more, starting over from a cursor they cannot read, and failing
 * the way the host and the sync engine expect when their service fails.
 * Everything goes through `ConnectorHost`, as in the daemon.
 */
export function connectorContract(name: string, make: () => Promise<ContractWorld>): void {
  describe(`connector contract: ${name}`, () => {
    const worlds: ContractWorld[] = [];
    afterEach(async () => {
      for (const world of worlds.splice(0)) await world.cleanup?.();
    });

    async function setup() {
      const world = await make();
      worlds.push(world);
      const audit = new AuditLog({ internalDir: world.internalDir, workspaceId: "contract" });
      const host = new ConnectorHost({ workspaceId: "contract", audit });
      await host.add(world.connector);
      const { id } = world.connector;
      /** Reads until the source has no more, from `cursor`. */
      const pass = async (cursor: string | null) => {
        const pages: FetchPage[] = [];
        let next = cursor;
        for (let calls = 0; calls < MAX_CALLS; calls++) {
          const page = await host.read(id, next);
          pages.push(page);
          next = page.next;
          if (!page.more || page.next === null) {
            const items = pages.flatMap((p) => p.items);
            return { pages, items, ids: new Set(items.map((i) => i.source_id)), next };
          }
        }
        throw new Error(`no end after ${MAX_CALLS} calls`);
      };
      return { world, host, id, pass };
    }

    it("is a valid connector that reads", async () => {
      const { world } = await setup();
      expect(() => validateConnector(world.connector)).not.toThrow();
      expect(world.connector.capabilities).toContain("read");
    });

    it("reads to the end, then only what is new", async () => {
      const { world, pass } = await setup();
      await world.add();
      // Syncs run minutes apart; some sources look back a little for edits.
      const later = () => world.advance?.(BETWEEN_SYNCS_MS);
      const first = await pass(null);
      expect(first.items.length).toBeGreaterThan(0);
      later();
      // The newest moment may be read once more, as a margin. Nothing else.
      const second = await pass(first.next);
      for (const id of second.ids) expect(first.ids).toContain(id);
      later();
      const third = await pass(second.next);
      expect(third.items).toEqual([]);
      later();
      await world.add();
      const fourth = await pass(third.next);
      expect([...fourth.ids].some((id) => !first.ids.has(id))).toBe(true);
    });

    it("keeps its cursors within what the host stores", async () => {
      const { world, pass } = await setup();
      await world.add();
      const { pages } = await pass(null);
      for (const page of pages) expect((page.next ?? "").length).toBeLessThanOrEqual(4096);
    });

    it("names only keys of its data as what somebody wrote", async () => {
      const { world, pass } = await setup();
      await world.add();
      const { items } = await pass(null);
      for (const item of items) {
        if (item.raw === undefined) continue;
        expect(typeof item.data === "object" && item.data !== null).toBe(true);
        // Never what tells the item apart.
        expect(item.raw).not.toContain("id");
      }
    });

    it("starts over from a cursor it cannot read", async () => {
      const { world, host, id } = await setup();
      await world.add();
      for (const cursor of ["{not json", "x".repeat(4096), JSON.stringify({ v: 999 })]) {
        const page = await host.read(id, cursor);
        expect(Array.isArray(page.items)).toBe(true);
      }
    });

    const faults: [Fault, "unauthorized" | "rate_limited" | "error"][] = [
      ["unauthorized", "unauthorized"],
      ["rate_limited", "rate_limited"],
      ["server", "error"],
      ["garbage", "error"],
      ["network", "error"],
    ];
    for (const [fault, status] of faults) {
      it(`fails as ${status} when the service answers ${fault}`, async (ctx) => {
        const { world, host, id } = await setup();
        if (!world.fail) return ctx.skip();
        const reason = world.skip?.[fault];
        if (reason !== undefined) return ctx.skip(reason);
        await world.add();
        world.fail(fault);
        const err = await host.read(id, null).then(
          () => null,
          (e: unknown) => e,
        );
        // The engine keeps a failure of the source as a result, and waits as long as it was told.
        expect(ConnectorFailure.is(err), String(err)).toBe(true);
        expect((err as ConnectorFailure).status).toBe(status);
        if (fault === "rate_limited") {
          expect((err as ConnectorFailure).retryAfterMs).toBe(7000);
        }
        expect(host.get(id)?.health.status).toBe(status);
        const health = await host.checkHealth(id);
        expect(health?.status).toBe(status);
        for (const text of [String(err), health?.message ?? ""]) {
          if (world.secret) expect(text).not.toContain(world.secret);
        }
        // And reads again once the service is back, and any wait it asked for is over.
        world.fail(null);
        if (fault === "rate_limited") {
          if (!world.advance) return;
          world.advance(7000);
        }
        await host.read(id, null);
        expect(host.get(id)?.health.status).toBe("ok");
      });
    }

    it("stops when told, also while the service does not answer", async (ctx) => {
      const { world, host, id } = await setup();
      if (!world.fail) return ctx.skip();
      world.fail("hang");
      const stop = new AbortController();
      const read = host.read(id, null, { signal: stop.signal }).then(
        () => null,
        (e: unknown) => e,
      );
      setTimeout(() => stop.abort(), 50);
      const err = await read;
      expect(err).toBeInstanceOf(ConnectorError);
      expect((err as ConnectorError).code).toBe("stopped");
      // Stopping says nothing about the source.
      expect(host.get(id)?.health.status).not.toBe("error");
    });
  });
}
