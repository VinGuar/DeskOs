import { type Monitor, type OsResult, ok } from "@deskos/core";
import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { codeOf, HelperSession, type HotkeyCodec, messageOf } from "./helper-session.ts";
import { type ScriptedAnswer, ScriptedHelperProcess } from "./scripted-helper.ts";

const MONITOR: Monitor = {
  id: "1",
  primary: true,
  bounds: { x: 0, y: 0, width: 1440, height: 900 },
  workArea: { x: 0, y: 25, width: 1440, height: 875 },
  scale: 2,
};

const CODEC: HotkeyCodec = {
  args: (hotkey) => {
    if (hotkey.key === "F24") throw new Error("F24 is not on this keyboard.");
    return { key: hotkey.key, mods: hotkey.modifiers.join(",") };
  },
  label: (combo) => combo.replace("Meta", "Cmd"),
  failure: (err, label) =>
    codeOf(err) === "taken" ? `${label} is taken.` : `No ${label}: ${messageOf(err)}`,
};

/** A desk whose helper holds hotkeys until it exits, as a real OS does. */
function setup() {
  const clock = new FakeClock();
  const hotkeys = new Map<number, Record<string, unknown>>();
  const requests: { op: string; args: Record<string, unknown> }[] = [];
  const failNext = new Map<string, ScriptedAnswer>();
  const processes: ScriptedHelperProcess[] = [];
  const errors: string[] = [];
  let monitorsAsked = 0;
  const answer = (op: string, args: Record<string, unknown>): ScriptedAnswer => {
    requests.push({ op, args });
    const failure = failNext.get(op);
    if (failure !== undefined) {
      failNext.delete(op);
      return failure;
    }
    switch (op) {
      case "registerHotkey":
        hotkeys.set(Number(args.hotkey), args);
        return { value: null };
      case "unregisterHotkey":
        hotkeys.delete(Number(args.hotkey));
        return { value: null };
      case "ping":
        return { value: { pid: 42 } };
      case "odd":
        return { value: "not a number" };
      default:
        return { error: `Unknown op: ${op}` };
    }
  };
  const session = new HelperSession({
    name: "test helper",
    spawn: () => {
      const p = new ScriptedHelperProcess(answer, "ready", () => hotkeys.clear());
      processes.push(p);
      return p;
    },
    clock,
    timing: { readyMs: 30_000, requestMs: 15_000, displaysDebounceMs: 500 },
    hotkeys: CODEC,
    monitors: async (): Promise<OsResult<Monitor[]>> => {
      monitorsAsked += 1;
      return ok([MONITOR]);
    },
    onError: (err) => errors.push(messageOf(err)),
  });
  const helper = () => {
    const p = processes.at(-1);
    if (!p) throw new Error("no helper started");
    return p;
  };
  const press = (id: number) => helper().emit(JSON.stringify({ event: "hotkey", hotkey: id }));
  return {
    clock,
    session,
    hotkeys,
    requests,
    failNext,
    processes,
    errors,
    helper,
    press,
    monitorsAsked: () => monitorsAsked,
  };
}

describe("HelperSession: hotkeys", () => {
  it("binds through the codec, runs the callback on a press, and unbinds once", async () => {
    const { session, hotkeys, requests, press, clock } = setup();
    let pressed = 0;
    const r = await session.registerHotkey("cmd+alt+K", () => {
      pressed += 1;
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect([...hotkeys.values()]).toEqual([{ key: "K", mods: "Alt,Meta", hotkey: 1 }]);
    press(1);
    press(2);
    expect(pressed).toBe(1);
    r.value.dispose();
    r.value.dispose();
    await clock.tick(0);
    expect(requests.filter((q) => q.op === "unregisterHotkey")).toHaveLength(1);
    expect(hotkeys.size).toBe(0);
    press(1);
    expect(pressed).toBe(1);
  });

  it("refuses what it cannot bind, in the codec's words", async () => {
    const { session, failNext } = setup();
    expect(await session.registerHotkey("Ctrl", () => {})).toMatchObject({
      ok: false,
      reason: "failed",
      message: "hotkey has no key: Ctrl",
    });
    expect(await session.registerHotkey("Ctrl+F24", () => {})).toMatchObject({
      message: "F24 is not on this keyboard.",
    });
    failNext.set("registerHotkey", { error: "in use", code: "taken" });
    expect(await session.registerHotkey("Meta+1", () => {})).toMatchObject({
      message: "Cmd+1 is taken.",
    });
    failNext.set("registerHotkey", { error: "the OS said no" });
    expect(await session.registerHotkey("Meta+1", () => {})).toMatchObject({
      message: "No Cmd+1: the OS said no",
    });
    const first = session.registerHotkey("Meta+2", () => {});
    expect(await session.registerHotkey("meta+2", () => {})).toMatchObject({
      message: "Cmd+2 is already registered",
    });
    expect((await first).ok).toBe(true);
    expect(await session.registerHotkey("Meta+2", () => {})).toMatchObject({
      message: "Cmd+2 is already registered",
    });
  });

  it("starts a helper that died again, after a pause, and binds its hotkeys again", async () => {
    const { session, hotkeys, processes, helper, press, errors, clock } = setup();
    let pressed = 0;
    await session.registerHotkey("Ctrl+Alt+1", () => {
      pressed += 1;
    });
    helper().exit(1);
    await clock.tick(0);
    expect(hotkeys.size).toBe(0);
    expect(errors).toEqual(["The test helper stopped; starting it again for the hotkeys."]);
    await clock.tick(999);
    expect(processes).toHaveLength(1);
    await clock.tick(1);
    await clock.tick(0);
    expect(processes).toHaveLength(2);
    expect([...hotkeys.keys()]).toEqual([1]);
    press(1);
    expect(pressed).toBe(1);

    // It keeps dying: the pause doubles.
    helper().exit(1);
    await clock.tick(1999);
    expect(processes).toHaveLength(2);
    await clock.tick(1);
    expect(processes).toHaveLength(3);
  });

  it("reports a hotkey the new helper could not bind again", async () => {
    const { session, helper, failNext, errors, clock } = setup();
    await session.registerHotkey("Ctrl+Alt+1", () => {});
    helper().exit(1);
    failNext.set("registerHotkey", { error: "now taken" });
    await clock.tick(1000);
    await clock.tick(0);
    expect(errors).toContain(
      "Hotkey Ctrl+Alt+1 was lost when the test helper restarted: now taken",
    );
  });

  it("leaves a dead helper alone when no hotkey needs it", async () => {
    const { session, processes, helper, errors, clock } = setup();
    await session.call("ping", {}, z.object({ pid: z.number() }));
    helper().exit(1);
    await clock.tick(120_000);
    expect(processes).toHaveLength(1);
    expect(errors).toEqual([]);
    // The next call starts one.
    await session.call("ping", {}, z.object({ pid: z.number() }));
    expect(processes).toHaveLength(2);
  });
});

describe("HelperSession: calls, displays, and closing", () => {
  it("checks the shape of each answer", async () => {
    const { session } = setup();
    await expect(session.call("odd", {}, z.number())).rejects.toMatchObject({
      code: "bad_reply",
      message: "The test helper gave an unexpected answer (odd).",
    });
  });

  it("tells monitor listeners once per burst of display changes", async () => {
    const { session, helper, clock, monitorsAsked } = setup();
    const seen: Monitor[][] = [];
    const sub = session.onMonitorsChanged((m) => seen.push(m));
    await clock.tick(0);
    for (let i = 0; i < 3; i++) helper().emit('{"event":"displays"}');
    await clock.tick(499);
    expect(seen).toEqual([]);
    await clock.tick(1);
    expect(seen).toEqual([[MONITOR]]);
    sub.dispose();
    sub.dispose();
    helper().emit('{"event":"displays"}');
    await clock.tick(500);
    expect(seen).toHaveLength(1);
    expect(monitorsAsked()).toBe(1);
  });

  it("runs serialized work one at a time, in order, past failures", async () => {
    const { session, clock } = setup();
    const order: string[] = [];
    const a = session.serialize(async () => {
      await session.sleep(100);
      order.push("a");
      throw new Error("a failed");
    });
    const b = session.serialize(async () => {
      order.push("b");
      return 2;
    });
    await clock.tick(100);
    await expect(a).rejects.toThrow("a failed");
    expect(await b).toBe(2);
    expect(order).toEqual(["a", "b"]);
  });

  it("stops for good on close", async () => {
    const { session, processes, helper, hotkeys, clock } = setup();
    await session.registerHotkey("Ctrl+Alt+1", () => {});
    const sub = session.onMonitorsChanged(() => {});
    session.close();
    await clock.tick(0);
    expect(helper().alive).toBe(false);
    expect(hotkeys.size).toBe(0);
    await clock.tick(120_000);
    expect(processes).toHaveLength(1);
    await expect(session.call("ping", {}, z.unknown())).rejects.toMatchObject({
      code: "closed",
      message: "DeskOS stopped using this desk.",
    });
    sub.dispose();
    session.onMonitorsChanged(() => {}).dispose();
    expect(processes).toHaveLength(1);
  });
});
