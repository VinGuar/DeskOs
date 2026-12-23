import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import {
  defaultStartFailure,
  firstLine,
  HelperClient,
  HelperError,
  type HelperEvent,
  type HelperProcess,
} from "./helper-client.ts";
import {
  type ScriptedAnswer,
  ScriptedHelperProcess,
  type ScriptedStart,
} from "./scripted-helper.ts";

/** A helper that answers ping and monitors, and whatever a test makes fail. */
function scripted(start: ScriptedStart = "ready") {
  const failNext = new Map<string, ScriptedAnswer>();
  const processes: ScriptedHelperProcess[] = [];
  const spawn = () => {
    const p = new ScriptedHelperProcess((op) => {
      const failure = failNext.get(op);
      if (failure !== undefined) {
        failNext.delete(op);
        return failure;
      }
      if (op === "ping") return { value: { pid: 42 } };
      if (op === "monitors") return { value: [{ id: "1" }] };
      return { error: `Unknown op: ${op}`, code: "unknown_op" };
    }, start);
    processes.push(p);
    return p;
  };
  const helper = () => {
    const p = processes.at(-1);
    if (!p) throw new Error("no helper started");
    return p;
  };
  return { spawn, failNext, helper };
}

function client(
  spawn: () => HelperProcess,
  clock = new FakeClock(),
  readyTimeoutMs = 30_000,
  extra: { startFailure?: (code: number | null, stderr: string, error?: Error) => string } = {},
) {
  const events: HelperEvent[] = [];
  let exits = 0;
  const c = new HelperClient({
    name: "test helper",
    spawn,
    clock,
    readyTimeoutMs,
    onEvent: (e) => events.push(e),
    onExit: () => {
      exits += 1;
    },
    ...extra,
  });
  return { c, clock, events, exits: () => exits };
}

describe("HelperClient", () => {
  it("answers requests by id once the helper is ready", async () => {
    const desk = scripted();
    const { c } = client(desk.spawn);
    await expect(c.request("ping")).rejects.toMatchObject({
      code: "stopped",
      message: "The test helper is not running.",
    });
    await c.ready;
    expect(c.alive).toBe(true);
    const [monitors, ping] = await Promise.all([c.request("monitors"), c.request("ping")]);
    expect(monitors).toEqual([{ id: "1" }]);
    expect(ping).toEqual({ pid: 42 });
  });

  it("turns error replies into HelperErrors with the OS's error number", async () => {
    const desk = scripted();
    const { c } = client(desk.spawn);
    await c.ready;
    desk.failNext.set("ping", { error: "Access is denied.", native: 5 });
    const err = await c.request("ping").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HelperError);
    expect(err).toMatchObject({ message: "Access is denied.", native: 5, code: undefined });
  });

  it("passes events on and ignores lines that are not the protocol", async () => {
    const desk = scripted();
    const { c, events } = client(desk.spawn);
    await c.ready;
    desk.helper().emit("WARNING: a runtime's chatter");
    desk.helper().emit('{"event":"displays"}');
    desk.helper().emit('{"event":"hotkey","hotkey":3}');
    desk.helper().emit('{"event":"ready","pid":1}');
    desk.helper().emit('{"id":999,"ok":true,"value":1}');
    expect(events).toEqual([{ type: "displays" }, { type: "hotkey", hotkey: 3 }]);
    expect(await c.request("ping")).toEqual({ pid: 42 });
  });

  it("gives up on a stuck request and stops the helper, so the next call starts fresh", async () => {
    const desk = scripted();
    const { c, clock, exits } = client(desk.spawn);
    await c.ready;
    desk.failNext.set("monitors", "hang");
    const stuck = c.request("monitors", {}, 1000).catch((e: unknown) => e);
    await clock.tick(1000);
    expect(await stuck).toMatchObject({
      code: "timeout",
      message: "The test helper did not answer in time (monitors).",
    });
    await clock.tick(0);
    expect(c.alive).toBe(false);
    expect(exits()).toBe(1);
  });

  it("fails every pending request when the helper dies", async () => {
    const desk = scripted();
    const { c, exits } = client(desk.spawn);
    await c.ready;
    desk.failNext.set("ping", "hang");
    const pending = c.request("ping").catch((e: unknown) => e);
    desk.helper().exit(1);
    expect(await pending).toMatchObject({
      code: "stopped",
      message: "The test helper stopped (ping).",
    });
    expect(exits()).toBe(1);
    c.close();
    expect(exits()).toBe(1);
  });

  it("says why it could not start", async () => {
    const crash = scripted({ stderr: "\r\n  first problem  \r\nmore\r\n", exitCode: 1 });
    await expect(client(crash.spawn).c.ready).rejects.toThrow(
      "The test helper stopped while starting: first problem",
    );

    const custom = scripted({ exitCode: 3 });
    await expect(
      client(custom.spawn, new FakeClock(), 1000, {
        startFailure: (code) => `exit ${String(code)}`,
      }).c.ready,
    ).rejects.toThrow("exit 3");

    const silent = scripted("silent");
    const slow = client(silent.spawn, new FakeClock(), 5000);
    const ready = slow.c.ready.catch((e: unknown) => e);
    await slow.clock.tick(5000);
    expect(await ready).toMatchObject({
      code: "start",
      message: "The test helper did not start within 5 seconds.",
    });
    expect(slow.exits()).toBe(0);
  });

  it("reports a spawn that throws", async () => {
    const throwing = new HelperClient({
      name: "test helper",
      clock: new FakeClock(),
      readyTimeoutMs: 1000,
      onEvent: () => {},
      onExit: () => {},
      spawn: () => {
        throw new Error("bad options");
      },
    });
    await expect(throwing.ready).rejects.toThrow(
      "The test helper stopped while starting: bad options",
    );
    expect(throwing.alive).toBe(false);
  });

  it("can be closed while it is still starting", async () => {
    const desk = scripted("silent");
    const { c } = client(desk.spawn);
    c.close();
    await expect(c.ready).rejects.toThrow("The test helper stopped while starting.");
  });
});

describe("start failures", () => {
  it("keeps the first line of what the helper printed", () => {
    expect(firstLine("\r\n  first problem  \r\nAt line:1\r\n")).toBe("first problem");
    expect(firstLine("x".repeat(400))).toHaveLength(300);
    const describe = defaultStartFailure("mac helper");
    expect(describe(1, "")).toBe("The mac helper stopped while starting.");
    expect(describe(null, "", new Error("spawn failed"))).toBe(
      "The mac helper stopped while starting: spawn failed",
    );
  });
});
