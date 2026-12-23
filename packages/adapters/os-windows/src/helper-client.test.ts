import path from "node:path";
import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { FakeWindowsDesk } from "./fake-desk.ts";
import {
  BOOTSTRAP,
  HelperClient,
  HelperError,
  type HelperEvent,
  type HelperProcess,
  powershellPath,
  startFailure,
} from "./helper-client.ts";

function client(desk: FakeWindowsDesk, clock = new FakeClock(), readyTimeoutMs = 30_000) {
  const events: HelperEvent[] = [];
  let exits = 0;
  const c = new HelperClient({
    spawn: desk.spawn,
    clock,
    readyTimeoutMs,
    onEvent: (e) => events.push(e),
    onExit: () => {
      exits += 1;
    },
  });
  return { c, clock, events, exits: () => exits };
}

describe("HelperClient", () => {
  it("answers requests by id once the helper is ready", async () => {
    const desk = new FakeWindowsDesk();
    const { c } = client(desk);
    await expect(c.request("ping")).rejects.toMatchObject({ code: "stopped" });
    await c.ready;
    expect(c.alive).toBe(true);
    const [monitors, ping] = await Promise.all([c.request("monitors"), c.request("ping")]);
    expect(monitors).toEqual(desk.monitors);
    expect(ping).toEqual({ pid: 42 });
  });

  it("turns error replies into HelperErrors with the Win32 code", async () => {
    const desk = new FakeWindowsDesk();
    const { c } = client(desk);
    await c.ready;
    desk.failNext("place", { error: "Access is denied.", win32: 5 });
    const err = await c.request("place", { hwnd: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HelperError);
    expect(err).toMatchObject({ message: "Access is denied.", win32: 5, code: undefined });
  });

  it("passes events on and ignores lines that are not the protocol", async () => {
    const desk = new FakeWindowsDesk();
    const { c, events } = client(desk);
    await c.ready;
    desk.helper.emit("WARNING: PowerShell chatter");
    desk.helper.emit('{"event":"displays"}');
    desk.press(3);
    desk.helper.emit('{"event":"ready","pid":1}');
    expect(events).toEqual([{ type: "displays" }, { type: "hotkey", hotkey: 3 }]);
    expect(await c.request("ping")).toEqual({ pid: 42 });
  });

  it("gives up on a stuck request and stops the helper, so the next call starts fresh", async () => {
    const desk = new FakeWindowsDesk();
    const { c, clock, exits } = client(desk);
    await c.ready;
    desk.failNext("windows", "hang");
    const stuck = c.request("windows", {}, 1000).catch((e: unknown) => e);
    await clock.tick(1000);
    expect(await stuck).toMatchObject({
      code: "timeout",
      message: "The Windows helper did not answer in time (windows).",
    });
    await clock.tick(0);
    expect(c.alive).toBe(false);
    expect(exits()).toBe(1);
  });

  it("fails every pending request when the helper dies", async () => {
    const desk = new FakeWindowsDesk();
    const { c, exits } = client(desk);
    await c.ready;
    desk.failNext("apps", "hang");
    const pending = c.request("apps").catch((e: unknown) => e);
    desk.helper.exit(1);
    expect(await pending).toMatchObject({
      code: "stopped",
      message: "The Windows helper stopped (apps).",
    });
    expect(exits()).toBe(1);
    c.close();
    expect(exits()).toBe(1);
  });

  it("says why it could not start", async () => {
    const constrained = new FakeWindowsDesk();
    constrained.startMode = "constrained";
    await expect(client(constrained).c.ready).rejects.toThrow(/Constrained Language mode/);

    const crash = new FakeWindowsDesk();
    crash.startMode = "crash";
    await expect(client(crash).c.ready).rejects.toThrow(
      "The Windows helper stopped while starting: Add-Type : Cannot add type. Compilation errors occurred.",
    );

    const silent = new FakeWindowsDesk();
    silent.startMode = "silent";
    const slow = client(silent, new FakeClock(), 5000);
    const ready = slow.c.ready.catch((e: unknown) => e);
    await slow.clock.tick(5000);
    expect(await ready).toMatchObject({
      message: "The Windows helper did not start within 5 seconds.",
    });
    expect(slow.exits()).toBe(0);
  });

  it("reports a missing PowerShell and a spawn that throws", async () => {
    const missing: HelperProcess = {
      write: () => {},
      onOutput: () => {},
      onErrorOutput: () => {},
      onExit: (cb) => {
        const err = Object.assign(new Error("spawn powershell.exe ENOENT"), { code: "ENOENT" });
        queueMicrotask(() => cb(null, err));
      },
      kill: () => {},
    };
    const opts = {
      clock: new FakeClock(),
      readyTimeoutMs: 1000,
      onEvent: () => {},
      onExit: () => {},
    };
    await expect(new HelperClient({ ...opts, spawn: () => missing }).ready).rejects.toThrow(
      "Windows PowerShell was not found",
    );
    const throwing = new HelperClient({
      ...opts,
      spawn: () => {
        throw new Error("bad options");
      },
    });
    await expect(throwing.ready).rejects.toThrow(
      "The Windows helper stopped while starting: bad options",
    );
    expect(throwing.alive).toBe(false);
  });

  it("can be closed while it is still starting", async () => {
    const desk = new FakeWindowsDesk();
    desk.startMode = "silent";
    const { c } = client(desk);
    c.close();
    await expect(c.ready).rejects.toThrow("The Windows helper stopped while starting.");
  });
});

describe("startFailure", () => {
  it("keeps the first line of what PowerShell printed", () => {
    expect(startFailure(1, "\r\n  first problem  \r\nAt line:1\r\n")).toBe(
      "The Windows helper stopped while starting: first problem",
    );
    expect(startFailure(1, "")).toBe("The Windows helper stopped while starting.");
  });
});

describe("how the helper starts", () => {
  it("runs Windows PowerShell from the Windows folder, never from PATH", () => {
    expect(powershellPath({ SystemRoot: "D:\\Win" })).toBe(
      path.win32.join("D:\\Win", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    );
    expect(powershellPath({})).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });

  it("passes no double quotes, which PowerShell's command line would mangle", () => {
    expect(BOOTSTRAP).not.toContain('"');
    expect(BOOTSTRAP).toContain("LanguageMode -ne 'FullLanguage'){exit 3}");
  });
});
