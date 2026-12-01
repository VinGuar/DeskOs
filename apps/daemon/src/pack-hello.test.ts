/**
 * M1-T11: pack-hello through the whole stack, and SPEC 10.3 item 11: turning
 * a pack off and on leaves the workspace consistent.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type BusEvent, commandPoint, NoteRepository, PackCatalog, panelPoint } from "@deskos/core";
import { greetingNoteSchema, helloPack } from "@deskos/pack-hello";
import { FakeConnector, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon } from "./daemon.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const configDir = path.join(t.dir, "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({
      workspaces: [
        {
          id: "home",
          name: "Home",
          type: "personal",
          path: path.join(t.dir, "home"),
          packs: ["hello"],
        },
      ],
    }),
  );
  const errors: unknown[] = [];
  const daemon = await Daemon.start({
    configDir,
    keychain: new FakeKeychain(),
    catalog: new PackCatalog([helloPack]),
    port: 0,
    onError: (e) => errors.push(e),
  });
  cleanups.push(() => daemon.stop(0));
  const w = daemon.workspace("home");
  if (!w) throw new Error("workspace did not open");
  const events: BusEvent[] = [];
  daemon.bus.subscribe("hello.*", (e) => void events.push(e), { workspaceId: "home" });
  return { daemon, w, errors, events };
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
}

describe("pack-hello", () => {
  it("loads with its own vocabulary; features that need a connector wait for one", async () => {
    const { w, errors } = await setup();
    expect(w.packs.status()).toEqual([
      {
        id: "hello",
        version: "0.1.0",
        name: "Hello",
        features: [
          { id: "greeter", state: "active" },
          { id: "messenger", state: "unavailable", reason: "needs chat:act" },
        ],
      },
    ]);
    expect(w.packs.label("work_item", { plural: true })).toBe("Greetings");
    expect(w.packs.label("person")).toBe("Friend");
    expect(w.packs.label("job")).toBe("Job");
    expect(w.packs.contributions(panelPoint).map((p) => p.value.title)).toEqual([
      "Greetings today",
    ]);
    expect(errors).toEqual([]);
  });

  it("commands, scheduled tasks, events, audit, and note types all work", async () => {
    const { w, events } = await setup();
    const command = w.packs.contribution(commandPoint, "hello.greet-world");
    await command?.value.run(new AbortController().signal);
    expect(events.map((e) => e.payload)).toEqual([{ to: "world", count: 1 }]);
    const audit = (await w.audit.read({ action: "hello.*" })).entries;
    expect(audit).toEqual([
      expect.objectContaining({ actor: { type: "feature", id: "hello/greeter" }, target: "world" }),
    ]);

    await w.scheduler.upsert({
      id: "hello_greeter_morning",
      kind: "hello.morning-greeting",
      payload: { to: "neighbors" },
      source: "test",
      trigger: { type: "once", at: new Date(Date.now() - 1000).toISOString() },
    });
    await until(() => events.length === 2);
    expect(events[1]?.payload).toEqual({ to: "neighbors", count: 2 });

    const greetings = new NoteRepository(w.vault, w.index, "greeting", greetingNoteSchema);
    const note = await greetings.create({ title: "Hi Sam", to: "Sam" });
    expect(note.note).toMatchObject({ type: "greeting", to: "Sam", mood: "cheerful" });
  });

  it("asks for approval before acting, and the act runs only through the gate", async () => {
    const { w } = await setup();
    const chat = new FakeConnector({ id: "chat", kind: "chat" });
    await w.connectors.add(chat, {
      capabilities: ["read", "draft", "act"],
      act_types: ["greeting.send"],
    });
    await w.settled();
    expect(w.packs.status()[0]?.features[1]).toEqual({ id: "messenger", state: "active" });

    await w.packs
      .contribution(commandPoint, "hello.send-greeting")
      ?.value.run(new AbortController().signal);
    const [pending] = w.pending();
    expect(pending).toMatchObject({
      source: "hello/messenger",
      action: { type: "greeting.send", target: "chat:team", params: { text: "Hello, team!" } },
    });
    expect(chat.performed).toEqual([]);
    const approval = await w.approve(pending?.id as string);
    expect(await w.connectors.act(approval)).toEqual({ ref: "chat-act-1" });
    expect(chat.performed.map((p) => p.req)).toEqual([
      { type: "greeting.send", target: "team", params: { text: "Hello, team!" } },
    ]);
  });

  it("turning the pack off and on again leaves the workspace consistent", async () => {
    const { w, errors, events } = await setup();
    await w.connectors.add(new FakeConnector({ id: "chat", kind: "chat" }), {
      capabilities: ["act"],
      act_types: ["greeting.send"],
    });
    await w.settled();
    await w.packs
      .contribution(commandPoint, "hello.send-greeting")
      ?.value.run(new AbortController().signal);
    const greetings = new NoteRepository(w.vault, w.index, "greeting", greetingNoteSchema);
    const note = await greetings.create({ title: "Hi Ana", to: "Ana" });
    await w.scheduler.upsert({
      id: "hello_greeter_hourly",
      kind: "hello.morning-greeting",
      payload: { to: "everyone" },
      source: "test",
      trigger: {
        type: "interval",
        every_ms: 3_600_000,
        anchor: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });

    expect(await w.packs.disable("hello", { by: { type: "user", id: "owner" } })).toBe(true);
    expect(w.packs.contributions(panelPoint)).toEqual([]);
    expect(w.packs.contributions(commandPoint)).toEqual([]);
    expect(w.notes.has("greeting")).toBe(false);
    // The pending request it raised is withdrawn, not left for the owner to trip over.
    expect(w.pending()).toEqual([]);
    // Its schedule stays on disk, dormant, and nothing errors.
    expect(w.scheduler.list().map((t) => t.id)).toEqual(["hello_greeter_hourly"]);
    expect(() =>
      w.scheduler.upsert({
        id: "x",
        kind: "hello.morning-greeting",
        source: "t",
        trigger: { type: "once", at: new Date().toISOString() },
      }),
    ).toThrow(/no handler/);
    // Notes it wrote stay readable as plain notes.
    expect(await w.vault.read(note.path)).toMatchObject({
      status: "entity",
      frontmatter: { type: "greeting", to: "Ana" },
    });

    await w.packs.enable("hello");
    expect(w.packs.contributions(panelPoint)).toHaveLength(1);
    expect(w.packs.contributions(commandPoint).map((c) => c.id)).toEqual([
      "hello.greet-world",
      "hello.send-greeting",
    ]);
    expect(w.notes.has("greeting")).toBe(true);
    await w.packs
      .contribution(commandPoint, "hello.greet-world")
      ?.value.run(new AbortController().signal);
    // A fresh context: the counter starts over.
    expect(events.at(-1)?.payload).toEqual({ to: "world", count: 1 });
    const audit = (await w.audit.read({ action: "pack.*" })).entries.map((e) => e.action);
    expect(audit).toEqual(["pack.enabled", "pack.disabled", "pack.enabled"]);
    expect(errors).toEqual([]);
  });
});
