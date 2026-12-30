import path from "node:path";
import { FAKE_CLOCK_EPOCH, FakeClock, FakeConnector, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ApprovalDeniedError, ApprovalGate, NotPendingError } from "../approvals/approval-gate.ts";
import { AuditLog } from "../audit/audit-log.ts";
import type { Capability } from "../capabilities.ts";
import { connectedItems } from "../connectors/connected-items.ts";
import { ConnectorHost } from "../connectors/connector-host.ts";
import { SyncedItemStore } from "../connectors/synced-items.ts";
import { type BusEvent, defineTopic, EventBus } from "../events/bus.ts";
import { Scheduler } from "../scheduler/scheduler.ts";
import { TerminalHistory } from "../terminal/history.ts";
import { defineNoteSchema, NoteSchemaRegistry } from "../vault/schema.ts";
import { commandPoint, defineExtensionPoint, panelPoint } from "./extension-points.ts";
import { definePack, type FeatureModule, PackCatalog, type PackManifestInput } from "./pack.ts";
import { type FeatureContext, PackHost } from "./pack-host.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const owner = { type: "user", id: "owner" } as const;
/** Interval triggers with no anchor fire at creation; anchor them so runs happen only on ticks. */
const anchor = (ms: number) => new Date(FAKE_CLOCK_EPOCH + ms).toISOString();

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function pack(manifest: Partial<PackManifestInput> & { id: string }, features: FeatureModule[]) {
  return definePack({ manifest: { version: "1.0.0", name: manifest.id, ...manifest }, features });
}

/** One workspace with every part the host can use. */
async function workspace(
  bus: EventBus,
  clock: FakeClock,
  catalog: PackCatalog,
  workspaceId = "ws-1",
  caps: Record<string, Capability[]> = {},
) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const internalDir = path.join(t.dir, ".deskos");
  const errors: unknown[] = [];
  const onError = (e: unknown) => errors.push(e);
  const audit = new AuditLog({ internalDir, workspaceId, clock });
  const scheduler = new Scheduler({ internalDir, workspaceId, clock, bus, onError });
  await scheduler.start();
  cleanups.push(() => scheduler.stop(0));
  const approvals = new ApprovalGate({ internalDir, workspaceId, audit, clock, bus, onError });
  await approvals.start();
  cleanups.push(() => approvals.close());
  const inbox = approvals.claimInbox();
  const notes = new NoteSchemaRegistry();
  const connectors = { ...caps };
  const host = new PackHost({
    workspaceId,
    catalog,
    audit,
    bus,
    scheduler,
    approvals,
    notes,
    clock,
    connectorCapabilities: (kind) => connectors[kind] ?? [],
    onError,
  });
  cleanups.push(() => host.close());
  const auditActions = async () => (await audit.read()).entries.map((e) => e.action);
  return { host, audit, scheduler, approvals, inbox, notes, errors, connectors, auditActions };
}

function setup(packs: ReturnType<typeof pack>[], caps: Record<string, Capability[]> = {}) {
  const clock = new FakeClock();
  const bus = new EventBus({ clock });
  const events: BusEvent[] = [];
  bus.subscribe("pack.*", (e) => {
    events.push(e);
  });
  const catalog = new PackCatalog(packs);
  return {
    clock,
    bus,
    events,
    catalog,
    make: (workspaceId = "ws-1", c = caps) => workspace(bus, clock, catalog, workspaceId, c),
  };
}

/** A feature that registers one of everything and records what happens to it. */
function kitchenSink(log: string[], ctxOut: { ctx?: FeatureContext } = {}): FeatureModule {
  return {
    id: "sink",
    register(ctx) {
      ctxOut.ctx = ctx;
      ctx.onDispose(() => log.push("dispose:first"));
      ctx.bus?.subscribe("garden.*", (e) => {
        log.push(`event:${e.topic}`);
      });
      ctx.scheduler?.register({
        kind: "water",
        payload: z.object({}),
        run: async () => {
          log.push("run:water");
        },
      });
      ctx.registerNoteType("plant", defineNoteSchema({ species: z.string().optional() }));
      ctx.contribute(panelPoint, "beds", { title: "Beds", component: "garden.beds" });
      ctx.contribute(commandPoint, "water-now", {
        title: "Water now",
        run: async () => {
          log.push("command:water-now");
        },
      });
      ctx.onDispose(() => log.push("dispose:last"));
    },
  };
}

const watered = defineTopic("garden.watered", z.object({ bed: z.string() }));

describe("PackHost enable and disable", () => {
  it("loads features, collects contributions, audits, and publishes", async () => {
    const log: string[] = [];
    const garden = pack({ id: "garden" }, [kitchenSink(log)]);
    const { make, events, bus } = setup([garden]);
    const { host, auditActions, notes } = await make();

    const status = await host.enable("garden", { by: owner });
    expect(status).toEqual({
      id: "garden",
      version: "1.0.0",
      name: "garden",
      features: [{ id: "sink", state: "active" }],
    });
    expect(host.enabled()).toEqual(["garden"]);
    expect(host.contributions(panelPoint).map((c) => [c.id, c.pack_id, c.feature_id])).toEqual([
      ["garden.beds", "garden", "sink"],
    ]);
    expect(host.contribution(commandPoint, "garden.water-now")?.value.title).toBe("Water now");
    expect(notes.has("plant")).toBe(true);
    await bus.publish("ws-1", watered, { bed: "north" });
    expect(log).toContain("event:garden.watered");
    expect(await auditActions()).toEqual(["pack.enabled"]);
    expect(events.map((e) => e.topic)).toEqual(["pack.enabled"]);
  });

  it("enabling twice is a no-op and an unknown pack is refused", async () => {
    let loads = 0;
    const garden = pack({ id: "garden" }, [{ id: "a", register: () => void loads++ }]);
    const { make } = setup([garden]);
    const { host, auditActions } = await make();
    await host.enable("garden");
    await host.enable("garden");
    expect(loads).toBe(1);
    expect(await auditActions()).toEqual(["pack.enabled"]);
    await expect(host.enable("nope")).rejects.toThrow(/not in the catalog/);
  });

  it("disable undoes everything the feature registered, newest first", async () => {
    const log: string[] = [];
    const out: { ctx?: FeatureContext } = {};
    const garden = pack({ id: "garden" }, [kitchenSink(log, out)]);
    const { make, bus, events } = setup([garden]);
    const { host, scheduler, notes, auditActions } = await make();
    const subsBefore = bus.size;
    await host.enable("garden");
    expect(bus.size).toBe(subsBefore + 1);

    expect(await host.disable("garden", { by: owner })).toBe(true);
    expect(log).toEqual(["dispose:last", "dispose:first"]);
    expect(bus.size).toBe(subsBefore);
    expect(notes.has("plant")).toBe(false);
    expect(host.contributions(panelPoint)).toEqual([]);
    expect(host.contributions(commandPoint)).toEqual([]);
    expect(() =>
      scheduler.upsert({
        kind: "garden.water",
        source: "t",
        trigger: { type: "interval", every_ms: 1000, anchor: anchor(1000) },
      }),
    ).toThrow(/no handler/);
    expect(host.enabled()).toEqual([]);
    expect(await auditActions()).toEqual(["pack.enabled", "pack.disabled"]);
    expect(events.map((e) => e.topic)).toEqual(["pack.enabled", "pack.disabled"]);
    expect(await host.disable("garden")).toBe(false);

    // The old context is dead: its signal fired and every call throws.
    const ctx = out.ctx as FeatureContext;
    expect(ctx.signal.aborted).toBe(true);
    expect(() => ctx.contribute(panelPoint, "late", { title: "Late", component: "x" })).toThrow(
      /unloaded/,
    );
    expect(() => ctx.bus?.subscribe("garden.*", () => {})).toThrow(/unloaded/);
    expect(() => ctx.onDispose(() => {})).toThrow(/unloaded/);
    await expect(ctx.audit({ action: "garden.late", outcome: "info" })).rejects.toThrow(/unloaded/);
  });

  it("re-enabling after disable loads a fresh context", async () => {
    const contexts: FeatureContext[] = [];
    const garden = pack({ id: "garden" }, [
      {
        id: "a",
        register(ctx) {
          contexts.push(ctx);
          ctx.contribute(panelPoint, "p", { title: "P", component: "x" });
        },
      },
    ]);
    const { make } = setup([garden]);
    const { host } = await make();
    await host.enable("garden");
    await host.disable("garden");
    await host.enable("garden");
    expect(contexts).toHaveLength(2);
    expect(contexts[0]).not.toBe(contexts[1]);
    expect(contexts[1]?.signal.aborted).toBe(false);
    expect(host.contributions(panelPoint)).toHaveLength(1);
  });

  it("a cleanup that throws is reported and the rest still run", async () => {
    const log: string[] = [];
    const garden = pack({ id: "garden" }, [
      {
        id: "a",
        register(ctx) {
          ctx.onDispose(() => log.push("first"));
          ctx.onDispose(() => {
            throw new Error("cleanup broke");
          });
          ctx.onDispose(async () => {
            log.push("last");
          });
        },
      },
    ]);
    const { make } = setup([garden]);
    const { host, errors } = await make();
    await host.enable("garden");
    await host.disable("garden");
    expect(log).toEqual(["last", "first"]);
    expect(errors).toEqual([expect.objectContaining({ message: "cleanup broke" })]);
  });
});

describe("PackHost schedules", () => {
  it("namespaces kinds and ids, keeps tasks dormant on disable, and resumes on enable", async () => {
    const runs: string[] = [];
    const garden = pack({ id: "garden" }, [
      {
        id: "beds",
        async register(ctx) {
          ctx.scheduler?.register({
            kind: "water",
            payload: z.object({ bed: z.string() }),
            run: async (c) => {
              runs.push(c.payload.bed);
            },
          });
          await ctx.scheduler?.upsert({
            id: "north",
            kind: "water",
            payload: { bed: "north" },
            trigger: { type: "interval", every_ms: 60_000, anchor: anchor(60_000) },
            misfire: "skip",
            misfire_grace_ms: 1000,
          });
        },
      },
    ]);
    const { make, clock } = setup([garden]);
    const { host, scheduler } = await make();
    await host.enable("garden");
    const [task] = scheduler.list();
    expect(task).toMatchObject({
      id: "garden_beds_north",
      kind: "garden.water",
      source: "garden/beds",
    });
    await clock.tick(60_000);
    await scheduler.idle();
    expect(runs).toEqual(["north"]);

    await host.disable("garden");
    await clock.tick(120_000);
    await scheduler.idle();
    expect(runs).toEqual(["north"]);
    expect(scheduler.list().map((t) => t.id)).toEqual(["garden_beds_north"]);

    await host.enable("garden");
    await clock.tick(60_000);
    await scheduler.idle();
    expect(runs).toEqual(["north", "north"]);
  });

  it("purgeSchedules removes the pack's tasks only", async () => {
    const feature = (id: string): FeatureModule => ({
      id: "beds",
      async register(ctx) {
        ctx.scheduler?.register({ kind: "water", payload: z.object({}), run: async () => {} });
        await ctx.scheduler?.upsert({
          id,
          kind: "water",
          payload: {},
          trigger: { type: "interval", every_ms: 60_000, anchor: anchor(60_000) },
        });
      },
    });
    const { make } = setup([
      pack({ id: "garden" }, [feature("a")]),
      pack({ id: "orchard" }, [feature("b")]),
    ]);
    const { host, scheduler, auditActions } = await make();
    await host.enable("garden");
    await host.enable("orchard");
    await host.disable("garden", { purgeSchedules: true });
    expect(scheduler.list().map((t) => t.id)).toEqual(["orchard_beds_b"]);
    expect(await auditActions()).toContain("pack.disabled");
  });

  it("a feature lists and removes only its own tasks and refuses bad local ids", async () => {
    let seen: string[] = [];
    let removedOther: boolean | undefined;
    const garden = pack({ id: "garden" }, [
      {
        id: "one",
        async register(ctx) {
          ctx.scheduler?.register({ kind: "a", payload: z.object({}), run: async () => {} });
          await ctx.scheduler?.upsert({
            id: "x",
            kind: "a",
            payload: {},
            trigger: { type: "interval", every_ms: 1000, anchor: anchor(1000) },
          });
        },
      },
      {
        id: "two",
        async register(ctx) {
          seen = (ctx.scheduler?.list() ?? []).map((t) => t.id);
          removedOther = await ctx.scheduler?.remove("x");
          await expect(
            ctx.scheduler?.upsert({
              id: "Bad_Id",
              kind: "a",
              payload: {},
              trigger: { type: "interval", every_ms: 1000, anchor: anchor(1000) },
            }),
          ).rejects.toThrow(/local id/);
        },
      },
    ]);
    const { make } = setup([garden]);
    const { host, scheduler } = await make();
    const status = await host.enable("garden");
    expect(status.features.map((f) => f.state)).toEqual(["active", "active"]);
    expect(seen).toEqual([]);
    expect(removedOther).toBe(false);
    expect(scheduler.list().map((t) => t.id)).toEqual(["garden_one_x"]);
  });
});

describe("PackHost namespacing", () => {
  it("a feature publishes and audits only under its pack id", async () => {
    const errors: string[] = [];
    const garden = pack({ id: "garden" }, [
      {
        id: "a",
        async register(ctx) {
          await ctx.bus?.publish(watered, { bed: "north" });
          await ctx.audit({ action: "garden.watered", outcome: "ok", target: "north" });
          for (const attempt of [
            () => ctx.bus?.publish(defineTopic("approval.fake", z.object({})), {}),
            () => ctx.audit({ action: "approval.approved", outcome: "info" }),
          ]) {
            try {
              await attempt();
            } catch (e) {
              errors.push((e as Error).message);
            }
          }
        },
      },
    ]);
    const { make, bus } = setup([garden]);
    const got: string[] = [];
    bus.subscribe("garden.*", (e) => {
      got.push(e.topic);
    });
    const { host, audit } = await make();
    await host.enable("garden");
    expect(got).toEqual(["garden.watered"]);
    expect(errors).toEqual([
      expect.stringMatching(/must start with "garden\."/),
      expect.stringMatching(/must start with "garden\."/),
    ]);
    const entries = (await audit.read({ action: "garden.*" })).entries;
    expect(entries).toEqual([
      expect.objectContaining({
        action: "garden.watered",
        actor: { type: "feature", id: "garden/a" },
        target: "north",
      }),
    ]);
  });

  it("two packs cannot claim the same contribution id, and the loser fails alone", async () => {
    const contributes = (id: string): FeatureModule => ({
      id,
      register(ctx) {
        ctx.contribute(panelPoint, "main", { title: id, component: "x" });
      },
    });
    const { make } = setup([pack({ id: "garden" }, [contributes("a"), contributes("b")])]);
    const { host } = await make();
    const status = await host.enable("garden");
    expect(status.features).toEqual([
      { id: "a", state: "active" },
      { id: "b", state: "failed", reason: expect.stringMatching(/already contributed/) },
    ]);
    expect(host.contributions(panelPoint).map((c) => c.value.title)).toEqual(["a"]);
  });

  it("works with an extension point defined outside core", async () => {
    const recipePoint = defineExtensionPoint("recipe", z.object({ servings: z.number() }));
    const { make } = setup([
      pack({ id: "kitchen" }, [
        {
          id: "a",
          register(ctx) {
            ctx.contribute(recipePoint, "soup", { servings: 4 });
          },
        },
      ]),
    ]);
    const { host } = await make();
    await host.enable("kitchen");
    expect(host.contribution(recipePoint, "kitchen.soup")?.value).toEqual({ servings: 4 });
  });
});

describe("PackHost failures", () => {
  it("a feature that throws is rolled back; the rest of the pack loads", async () => {
    const garden = pack({ id: "garden" }, [
      {
        id: "broken",
        register(ctx) {
          ctx.contribute(panelPoint, "half", { title: "Half", component: "x" });
          ctx.registerNoteType("seed", defineNoteSchema({}));
          throw new Error("boom");
        },
      },
      {
        id: "fine",
        register(ctx) {
          ctx.contribute(panelPoint, "ok", { title: "Ok", component: "x" });
        },
      },
    ]);
    const { make } = setup([garden]);
    const { host, notes, errors, auditActions } = await make();
    const status = await host.enable("garden");
    expect(status.features).toEqual([
      { id: "broken", state: "failed", reason: "boom" },
      { id: "fine", state: "active" },
    ]);
    expect(host.contributions(panelPoint).map((c) => c.id)).toEqual(["garden.ok"]);
    expect(notes.has("seed")).toBe(false);
    expect(errors).toEqual([expect.objectContaining({ message: "boom" })]);
    expect(await auditActions()).toEqual(["pack.feature.failed", "pack.enabled"]);
  });

  it("a feature that never finishes registering times out and its late calls fail", async () => {
    let ctx: FeatureContext | undefined;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let lateError: unknown;
    const garden = pack({ id: "garden" }, [
      {
        id: "slow",
        async register(c) {
          ctx = c;
          await gate;
          try {
            c.contribute(panelPoint, "late", { title: "Late", component: "x" });
          } catch (e) {
            lateError = e;
          }
        },
      },
    ]);
    const { make, clock } = setup([garden]);
    const { host } = await make();
    const enabling = host.enable("garden");
    await until(() => ctx !== undefined);
    await clock.tick(10_000);
    const status = await enabling;
    expect(status.features).toEqual([
      { id: "slow", state: "failed", reason: expect.stringMatching(/did not finish registering/) },
    ]);
    expect(ctx?.signal.aborted).toBe(true);
    release();
    await until(() => lateError !== undefined);
    expect(String(lateError)).toMatch(/unloaded/);
    expect(host.contributions(panelPoint)).toEqual([]);
  });

  it("an enable that cannot be audited is rolled back", async () => {
    const log: string[] = [];
    const { make } = setup([pack({ id: "garden" }, [kitchenSink(log)])]);
    const { host, audit, notes } = await make();
    const real = audit.record.bind(audit);
    audit.record = async (entry) => {
      if (entry.action === "pack.enabled") throw new Error("disk full");
      return real(entry);
    };
    await expect(host.enable("garden")).rejects.toThrow("disk full");
    expect(host.enabled()).toEqual([]);
    expect(host.contributions(panelPoint)).toEqual([]);
    expect(notes.has("plant")).toBe(false);
    expect(log).toEqual(["dispose:last", "dispose:first"]);
    audit.record = real;
    expect((await host.enable("garden")).features[0]?.state).toBe("active");
  });

  it("a failed feature stays failed until the pack is re-enabled", async () => {
    let tries = 0;
    const garden = pack({ id: "garden" }, [
      {
        id: "flaky",
        register() {
          tries++;
          if (tries === 1) throw new Error("first time");
        },
      },
    ]);
    const { make } = setup([garden]);
    const { host } = await make();
    await host.enable("garden");
    await host.reevaluate();
    expect(tries).toBe(1);
    await host.disable("garden");
    const status = await host.enable("garden");
    expect(status.features[0]?.state).toBe("active");
  });
});

describe("PackHost connector needs", () => {
  const mailPack = () =>
    pack({ id: "mailroom", optional: ["email"] }, [
      {
        id: "sorter",
        needs: [{ connector: "email", capability: "read" }],
        register(ctx) {
          ctx.contribute(panelPoint, "unread", { title: "Unread", component: "x" });
        },
      },
      { id: "always", register() {} },
    ]);

  it("a feature with unmet needs is unavailable, not an error", async () => {
    const { make } = setup([mailPack()]);
    const { host, errors } = await make();
    const status = await host.enable("mailroom");
    expect(status.features).toEqual([
      { id: "sorter", state: "unavailable", reason: "needs email:read" },
      { id: "always", state: "active" },
    ]);
    expect(errors).toEqual([]);
    expect(host.contributions(panelPoint)).toEqual([]);
  });

  it("reevaluate loads features when connectors arrive and unloads them when they go", async () => {
    const { make, events } = setup([mailPack()]);
    const { host, connectors } = await make();
    await host.enable("mailroom");
    connectors.email = ["read", "draft"];
    await host.reevaluate();
    expect(host.status()[0]?.features[0]).toEqual({ id: "sorter", state: "active" });
    expect(host.contributions(panelPoint)).toHaveLength(1);

    connectors.email = ["draft"];
    await host.reevaluate();
    expect(host.status()[0]?.features[0]).toEqual({
      id: "sorter",
      state: "unavailable",
      reason: "needs email:read",
    });
    expect(host.contributions(panelPoint)).toEqual([]);
    await host.reevaluate();
    expect(events.map((e) => e.topic)).toEqual([
      "pack.enabled",
      "pack.features.changed",
      "pack.features.changed",
    ]);
  });

  it("the feature sees connector capabilities through ctx", async () => {
    let seen: readonly Capability[] = [];
    const { make } = setup([
      pack({ id: "mailroom" }, [
        {
          id: "a",
          register(ctx) {
            seen = ctx.connectorCapabilities("email");
          },
        },
      ]),
    ]);
    const { host } = await make("ws-1", { email: ["read"] });
    await host.enable("mailroom");
    expect(seen).toEqual(["read"]);
  });
});

describe("PackHost approvals", () => {
  const send = { type: "note.share", target: "chat:room", params: { text: "hi" } };

  function requester(id: string, out: { ctx?: FeatureContext }): FeatureModule {
    return {
      id,
      register(ctx) {
        out.ctx = ctx;
      },
    };
  }

  it("stamps the feature as requester and runs its own approved act", async () => {
    const a: { ctx?: FeatureContext } = {};
    const { make } = setup([pack({ id: "garden" }, [requester("a", a)])]);
    const { host, inbox, auditActions } = await make();
    await host.enable("garden");
    const approvals = a.ctx?.approvals;
    if (!approvals) throw new Error("no approvals");
    const pending = await approvals.submit({ title: "Share", action: send });
    expect(pending).toMatchObject({
      requested_by: { type: "feature", id: "garden/a" },
      source: "garden/a",
    });
    expect(approvals.list().map((p) => p.id)).toEqual([pending.id]);
    const decision = approvals.awaitDecision(pending.id);
    const approval = await inbox.approve(pending.id, { by: owner });
    expect(await decision).toBe(approval);
    expect(await approvals.execute(approval, send, async () => "sent")).toBe("sent");
    expect(await auditActions()).toEqual([
      "pack.enabled",
      "approval.requested",
      "approval.approved",
      "act.started",
      "act.executed",
    ]);
  });

  it("a feature cannot wait on, cancel, or execute another feature's request", async () => {
    const a: { ctx?: FeatureContext } = {};
    const b: { ctx?: FeatureContext } = {};
    const { make } = setup([pack({ id: "garden" }, [requester("a", a), requester("b", b)])]);
    const { host, inbox, audit } = await make();
    await host.enable("garden");
    const pending = await a.ctx?.approvals?.submit({ title: "Share", action: send });
    const id = pending?.id as string;
    await expect(b.ctx?.approvals?.awaitDecision(id)).rejects.toBeInstanceOf(NotPendingError);
    await expect(b.ctx?.approvals?.cancel(id)).rejects.toBeInstanceOf(NotPendingError);
    expect(b.ctx?.approvals?.list()).toEqual([]);

    const approval = await inbox.approve(id, { by: owner });
    let ran = false;
    await expect(
      b.ctx?.approvals?.execute(approval, send, async () => {
        ran = true;
      }),
    ).rejects.toMatchObject({ name: ApprovalDeniedError.name, reason: "foreign" });
    expect(ran).toBe(false);
    const denied = (await audit.read({ action: "act.denied" })).entries;
    expect(denied).toEqual([
      expect.objectContaining({
        actor: { type: "feature", id: "garden/b" },
        data: { reason: "foreign", approval_id: approval.id },
      }),
    ]);
    // The rightful feature can still use it.
    expect(await a.ctx?.approvals?.execute(approval, send, async () => "ok")).toBe("ok");
  });

  it("a feature can cancel its own request and use request() for submit plus wait", async () => {
    const a: { ctx?: FeatureContext } = {};
    const { make } = setup([pack({ id: "garden" }, [requester("a", a)])]);
    const { host, inbox, auditActions } = await make();
    await host.enable("garden");
    const approvals = a.ctx?.approvals;
    if (!approvals) throw new Error("no approvals");
    const first = await approvals.submit({ title: "Share", action: send });
    expect(await approvals.cancel(first.id)).toMatchObject({
      reason: "cancelled",
      by: { type: "feature", id: "garden/a" },
    });
    const deciding = approvals.request({ title: "Share again", action: send });
    await until(() => inbox.list().length === 1);
    const [second] = inbox.list();
    await inbox.reject(second?.id as string, { by: owner });
    expect(await deciding).toMatchObject({ kind: "rejection", reason: "rejected" });
    expect(await auditActions()).toEqual([
      "pack.enabled",
      "approval.requested",
      "approval.cancelled",
      "approval.requested",
      "approval.rejected",
    ]);
  });

  it("the facade has no way to decide or pause", async () => {
    const a: { ctx?: FeatureContext } = {};
    const { make } = setup([pack({ id: "garden" }, [requester("a", a)])]);
    const { host } = await make();
    await host.enable("garden");
    const keys = Object.keys(a.ctx?.approvals ?? {}).sort();
    expect(keys).toEqual(["awaitDecision", "cancel", "execute", "list", "request", "submit"]);
    expect(Object.isFrozen(a.ctx?.approvals)).toBe(true);
    expect(Object.isFrozen(a.ctx)).toBe(true);
  });

  it("disable cancels the pack's pending requests; close keeps them", async () => {
    const a: { ctx?: FeatureContext } = {};
    const o: { ctx?: FeatureContext } = {};
    const { make } = setup([
      pack({ id: "garden" }, [requester("a", a)]),
      pack({ id: "orchard" }, [requester("a", o)]),
    ]);
    const { host, approvals } = await make();
    await host.enable("garden");
    await host.enable("orchard");
    const mine = await a.ctx?.approvals?.submit({ title: "Share", action: send });
    const waiting = a.ctx?.approvals?.awaitDecision(mine?.id as string);
    await o.ctx?.approvals?.submit({ title: "Other", action: send });
    await host.disable("garden", { by: owner });
    expect(await waiting).toMatchObject({ kind: "rejection", reason: "cancelled", by: owner });
    expect(approvals.list().map((p) => p.source)).toEqual(["orchard/a"]);

    await host.close();
    expect(approvals.list().map((p) => p.source)).toEqual(["orchard/a"]);
    await expect(host.enable("garden")).rejects.toThrow(/closed/);
  });
});

describe("PackHost vocabulary", () => {
  it("first enabled pack that labels an entity wins, core default otherwise", async () => {
    const { make } = setup([
      pack(
        { id: "garden", vocabulary: { work_item: { singular: "Chore", plural: "Chores" } } },
        [],
      ),
      pack(
        {
          id: "kitchen",
          vocabulary: {
            work_item: { singular: "Recipe", plural: "Recipes" },
            person: { singular: "Cook", plural: "Cooks" },
          },
        },
        [],
      ),
    ]);
    const { host } = await make();
    expect(host.label("work_item")).toBe("Work item");
    expect(host.label("person", { plural: true })).toBe("People");
    await host.enable("garden");
    await host.enable("kitchen");
    expect(host.label("work_item", { plural: true })).toBe("Chores");
    expect(host.label("person")).toBe("Cook");
    await host.disable("garden");
    expect(host.label("work_item")).toBe("Recipe");
  });
});

describe("PackHost isolation", () => {
  it("one pack in two workspaces gets separate contexts, events, and contributions", async () => {
    const seen: Record<string, string[]> = {};
    const garden = pack({ id: "garden" }, [
      {
        id: "a",
        register(ctx) {
          const list: string[] = [];
          seen[ctx.workspaceId] = list;
          ctx.bus?.subscribe(watered, (e) => {
            list.push(e.payload.bed);
          });
          ctx.contribute(panelPoint, "beds", { title: ctx.workspaceId, component: "x" });
        },
      },
    ]);
    const { make, bus } = setup([garden]);
    const one = await make("ws-1");
    const two = await make("ws-2");
    await one.host.enable("garden");
    await two.host.enable("garden");
    await bus.publish("ws-1", watered, { bed: "north" });
    await bus.publish("ws-2", watered, { bed: "south" });
    expect(seen).toEqual({ "ws-1": ["north"], "ws-2": ["south"] });
    expect(one.host.contributions(panelPoint).map((c) => c.value.title)).toEqual(["ws-1"]);
    expect(two.host.contributions(panelPoint).map((c) => c.value.title)).toEqual(["ws-2"]);
    await one.host.disable("garden");
    expect(two.host.contributions(panelPoint)).toHaveLength(1);
    expect(two.host.enabled()).toEqual(["garden"]);
  });

  it("refuses parts that belong to another workspace", async () => {
    const { make, catalog, clock } = setup([]);
    const one = await make("ws-1");
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const otherAudit = new AuditLog({ internalDir: t.dir, workspaceId: "ws-2", clock });
    expect(() => new PackHost({ workspaceId: "ws-2", catalog, audit: one.audit })).toThrow(
      /audit log/,
    );
    expect(
      () =>
        new PackHost({
          workspaceId: "ws-2",
          catalog,
          audit: otherAudit,
          scheduler: one.scheduler,
        }),
    ).toThrow(/scheduler/);
    expect(
      () =>
        new PackHost({
          workspaceId: "ws-2",
          catalog,
          audit: otherAudit,
          approvals: one.approvals,
        }),
    ).toThrow(/approval gate/);
    const items = connectedItems(
      new SyncedItemStore({ internalDir: t.dir, workspaceId: "ws-1", clock }),
      { describing: () => [] },
    );
    expect(() => new PackHost({ workspaceId: "ws-2", catalog, audit: otherAudit, items })).toThrow(
      /connected items/,
    );
    expect(() => new PackHost({ workspaceId: "", catalog, audit: otherAudit })).toThrow();
    expect(
      () => new PackHost({ workspaceId: "ws-2", catalog, audit: otherAudit, registerTimeoutMs: 0 }),
    ).toThrow(/registerTimeoutMs/);
  });

  it("lets a feature look at connected items until it unloads", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const clock = new FakeClock();
    const audit = new AuditLog({ internalDir: t.dir, workspaceId: "ws-1", clock });
    const store = new SyncedItemStore({ internalDir: t.dir, workspaceId: "ws-1", clock });
    const seed = (n: number) =>
      store.store("team", [{ source_id: `m${n}`, kind: "chat.message", data: { n } }]);
    let ctx: FeatureContext | undefined;
    const heard: unknown[] = [];
    const host = new PackHost({
      workspaceId: "ws-1",
      audit,
      items: connectedItems(store, { describing: () => [{ id: "team", kind: "chat" }] }),
      catalog: new PackCatalog([
        pack({ id: "garden" }, [
          {
            id: "a",
            register(c) {
              ctx = c;
              c.items?.subscribe((_, ids) => heard.push(ids));
            },
          },
        ]),
      ]),
    });
    cleanups.push(() => host.close());
    await host.enable("garden");
    await seed(1);
    const items = ctx?.items;
    if (!items) throw new Error("no items");
    expect(items.connectors("chat")).toEqual(["team"]);
    expect(await items.list("team")).toMatchObject([{ source_id: "m1" }]);
    expect(await items.get("team", "m1")).toMatchObject({ data: { n: 1 } });

    await host.disable("garden");
    await seed(2);
    expect(heard).toEqual([["m1"]]);
    expect(() => items.connectors("chat")).toThrow(/unloaded/);
    await expect(items.list("team")).rejects.toThrow(/unloaded/);
    await expect(items.get("team", "m1")).rejects.toThrow(/unloaded/);
  });

  it("lets a feature look at the terminal history until it unloads", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const clock = new FakeClock();
    const audit = new AuditLog({ internalDir: t.dir, workspaceId: "ws-1", clock });
    const history = new TerminalHistory({
      internalDir: t.dir,
      workspaceId: "ws-1",
      folder: t.dir,
      clock,
    });
    let ctx: FeatureContext | undefined;
    let heard = 0;
    const catalog = new PackCatalog([
      pack({ id: "garden" }, [
        {
          id: "a",
          register(c) {
            ctx = c;
            c.terminal?.subscribe(() => heard++);
          },
        },
      ]),
    ]);
    const otherAudit = new AuditLog({ internalDir: t.dir, workspaceId: "ws-2", clock });
    expect(
      () => new PackHost({ workspaceId: "ws-2", catalog, audit: otherAudit, terminal: history }),
    ).toThrow(/terminal history/);

    const host = new PackHost({ workspaceId: "ws-1", audit, terminal: history, catalog });
    cleanups.push(() => host.close());
    await history.start();
    cleanups.push(() => history.stop());
    await host.enable("garden");
    const terminal = ctx?.terminal;
    if (!terminal) throw new Error("no terminal");
    await history.add({ command: "water", cwd: t.dir });
    expect(await terminal.list()).toMatchObject([{ command: "water" }]);
    await clock.tick(15_000);
    await expect.poll(() => heard, { timeout: 10_000 }).toBe(1);

    await host.disable("garden");
    await history.add({ command: "weed", cwd: t.dir });
    await clock.tick(15_000);
    await history.stop();
    expect(heard).toBe(1);
    expect(() => terminal.subscribe(() => {})).toThrow(/unloaded/);
    await expect(terminal.list()).rejects.toThrow(/unloaded/);
  });

  it("a host with no bus, scheduler, gate, or notes gives features nulls and clear errors", async () => {
    let ctx: FeatureContext | undefined;
    const catalog = new PackCatalog([
      pack({ id: "garden" }, [
        {
          id: "a",
          register(c) {
            ctx = c;
          },
        },
      ]),
    ]);
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const clock = new FakeClock();
    const audit = new AuditLog({ internalDir: t.dir, workspaceId: "ws-1", clock });
    const host = new PackHost({ workspaceId: "ws-1", catalog, audit, clock });
    await host.enable("garden");
    expect(ctx?.bus).toBeNull();
    expect(ctx?.scheduler).toBeNull();
    expect(ctx?.approvals).toBeNull();
    expect(() => ctx?.registerNoteType("seed", defineNoteSchema({}))).toThrow(/note schema/);
    expect(ctx?.connectorCapabilities("email")).toEqual([]);
    expect(ctx?.label("job")).toBe("Job");
    expect(await host.disable("garden", { purgeSchedules: true })).toBe(true);
    await host.close();
    await host.close();
  });
});

describe("PackHost with a ConnectorHost", () => {
  it("features follow connectors as they are added, lose auth, and are removed", async () => {
    const mailroom = pack({ id: "mailroom", optional: ["email"] }, [
      {
        id: "sorter",
        needs: [{ connector: "email", capability: "read" }],
        register(ctx) {
          ctx.contribute(panelPoint, "unread", { title: "Unread", component: "x" });
        },
      },
    ]);
    const clock = new FakeClock();
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const audit = new AuditLog({ internalDir: t.dir, workspaceId: "ws-1", clock });
    let reevaluating: Promise<void> = Promise.resolve();
    let host: PackHost | null = null;
    const connectors = new ConnectorHost({
      workspaceId: "ws-1",
      audit,
      clock,
      onChange: () => {
        if (host) reevaluating = host.reevaluate();
      },
    });
    host = new PackHost({
      workspaceId: "ws-1",
      catalog: new PackCatalog([mailroom]),
      audit,
      clock,
      connectorCapabilities: (kind) => connectors.capabilities(kind),
    });
    cleanups.push(() => host?.close());
    await host.enable("mailroom");
    expect(host.status()[0]?.features[0]?.state).toBe("unavailable");

    const mail = new FakeConnector({ id: "mail", kind: "email" });
    await connectors.add(mail);
    await reevaluating;
    expect(host.status()[0]?.features[0]?.state).toBe("active");

    mail.failNext("read", "unauthorized");
    await connectors.read("mail", null).catch(() => {});
    await reevaluating;
    expect(host.status()[0]?.features[0]?.state).toBe("unavailable");

    await connectors.read("mail", null);
    await reevaluating;
    expect(host.contributions(panelPoint)).toHaveLength(1);

    await connectors.remove("mail");
    await reevaluating;
    expect(host.contributions(panelPoint)).toEqual([]);
  });
});
