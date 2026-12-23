import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { monitorSchema, systemClock, windowInfoSchema } from "@deskos/core";
import { osAdapterContract } from "@deskos/os-contract";
import { HelperClient } from "@deskos/os-helper";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALT, CONTROL, SHIFT } from "./keys.ts";
import { LinuxOsAdapter } from "./linux-os-adapter.ts";
import { windowListSchema } from "./protocol.ts";
import { linuxStartFailure, spawnPythonHelper } from "./python.ts";
import { realSystem, which } from "./system.ts";

/**
 * helper.py on a real X server: a private Xvfb display with no window
 * manager, so it never touches the desk of whoever runs it. Linux only.
 * Missing pieces (Xvfb, python3, libX11) skip the tests, unless
 * DESKOS_REQUIRE_X=1 (CI's ubuntu job), where they fail.
 */

const onLinux = process.platform === "linux";
const required = process.env.DESKOS_REQUIRE_X === "1";
const SLOW = 60_000;
const FIXTURE = fileURLToPath(new URL("./helper/window.fixture.py", import.meta.url));
const F12 = 0xffc9;
const KEYSYM = { Control_L: 0xffe3, Alt_L: 0xffe9, Shift_L: 0xffe1 };

function readLine(stream: NodeJS.ReadableStream, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => {
      stream.off("data", onData);
      reject(new Error(`No line within ${timeoutMs} ms (got ${JSON.stringify(text)}).`));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      text += chunk.toString();
      const end = text.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      stream.off("data", onData);
      resolve(text.slice(0, end).trim());
    };
    stream.on("data", onData);
  });
}

function exited(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The process did not exit.")), timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("Timed out.");
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.runIf(onLinux)("helper.py on an Xvfb display", () => {
  let xvfb: ChildProcess | null = null;
  let env: Record<string, string> = {};
  let python = "python3";
  let ready = false;
  let tmp: string;
  let os: LinuxOsAdapter;
  let helper: HelperClient;
  const children: ChildProcess[] = [];

  function openWindow(title: string, rect = [40, 40, 400, 300]) {
    const child = spawn(python, ["-I", FIXTURE, title, ...rect.map(String)], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    return child;
  }

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "deskos-x11-"));
    const xvfbPath = which(realSystem, "Xvfb", process.env);
    const pythonPath = which(realSystem, "python3", process.env);
    if (xvfbPath === null || pythonPath === null) {
      if (required)
        throw new Error(`Missing: ${xvfbPath ? "" : "Xvfb "}${pythonPath ? "" : "python3"}`);
      return;
    }
    python = pythonPath;
    // -displayfd: Xvfb picks a free display and writes its number on fd 3.
    const server = spawn(
      xvfbPath,
      ["-displayfd", "3", "-screen", "0", "1280x800x24", "-nolisten", "tcp"],
      // stderr ignored: xkbcomp's warnings could fill an unread pipe and stall the server.
      { stdio: ["ignore", "ignore", "ignore", "pipe"] },
    );
    xvfb = server;
    const fd = server.stdio[3] as NodeJS.ReadableStream;
    const display = await readLine(fd, 15_000);
    env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmp, DISPLAY: `:${display}` };
    os = new LinuxOsAdapter({ configDir: tmp, home: tmp, env });
    helper = new HelperClient({
      name: "Linux helper",
      spawn: () => spawnPythonHelper(python, env),
      startFailure: linuxStartFailure,
      clock: systemClock,
      readyTimeoutMs: 20_000,
      onEvent: () => {},
      onExit: () => {},
    });
    try {
      await helper.ready;
      ready = true;
    } catch (err) {
      // Only a missing libX11 is an excuse; a helper that does not start is a bug.
      if (required || !/libX11/.test(String(err))) throw err;
    }
  }, SLOW);

  afterAll(async () => {
    helper?.close();
    await os?.close();
    for (const child of children) child.kill();
    xvfb?.kill();
    if (xvfb) await exited(xvfb, 10_000).catch(() => null);
    rmSync(tmp, { recursive: true, force: true });
  });

  it(
    "reads the screen",
    async () => {
      if (!ready) return;
      const monitors = await os.listMonitors();
      expect(monitors.ok, monitors.ok ? "" : monitors.message).toBe(true);
      if (!monitors.ok) return;
      expect(monitors.value).toHaveLength(1);
      const [m] = monitors.value;
      expect(monitorSchema.safeParse(m).success).toBe(true);
      expect(m).toMatchObject({
        primary: true,
        bounds: { x: 0, y: 0, width: 1280, height: 800 },
        // No window manager, no panels.
        workArea: { x: 0, y: 0, width: 1280, height: 800 },
        scale: 1,
      });
    },
    SLOW,
  );

  it(
    "lists, places, focuses, and closes a window without a window manager",
    async () => {
      if (!ready) return;
      const child = openWindow("DeskOS test window");
      const id = (
        JSON.parse(await readLine(child.stdout as NodeJS.ReadableStream, 10_000)) as {
          window: number;
        }
      ).window;
      const list = windowListSchema.parse(await helper.request("windows", {}));
      expect(list.managed).toBe(false);
      const raw = list.windows.find((w) => w.id === id);
      expect(raw).toMatchObject({
        pid: child.pid,
        wmClass: ["deskos-fixture", "DeskosFixture"],
        title: "DeskOS test window",
        viewable: true,
        managed: false,
        rect: { x: 40, y: 40, width: 400, height: 300 },
      });
      const windows = await os.listWindows();
      expect(windows.ok, windows.ok ? "" : windows.message).toBe(true);
      if (!windows.ok) return;
      const mine = windows.value.find((w) => w.id === String(id));
      expect(windowInfoSchema.safeParse(mine).success).toBe(true);
      expect(mine).toMatchObject({ app: "DeskosFixture", title: "DeskOS test window" });

      const rect = { x: 200, y: 120, width: 640, height: 480 };
      expect(await helper.request("place", { window: id, rect, raise: true })).toBeNull();
      const moved = await until(async () => {
        const now = windowListSchema.parse(await helper.request("windows", {}));
        const w = now.windows.find((x) => x.id === id);
        return w && w.rect.x === rect.x && w.rect.width === rect.width ? w : undefined;
      });
      expect(moved.rect).toEqual(rect);

      expect(await os.focusWindow({ id: String(id) })).toMatchObject({ ok: true });
      expect(await os.focusWindow({ id: "99999999" })).toMatchObject({ ok: false });
      expect(
        await helper.request("place", { window: 99999999, rect }).catch((e) => e),
      ).toMatchObject({ code: "gone" });
      expect(await helper.request("nope", {}).catch((e) => e)).toMatchObject({
        code: "unknown_op",
      });

      // WM_DELETE_WINDOW: the window's own close.
      expect(await helper.request("close", { window: id })).toBeNull();
      expect(await exited(child, 10_000)).toBe(0);
    },
    SLOW,
  );

  it(
    "opens a mode's app, places its window, and moves the same window when run again",
    async () => {
      if (!ready) return;
      // An app the mode starts by path: its name is the window class it expects.
      const app = path.join(tmp, "deskos-fixture");
      writeFileSync(
        app,
        ["#!/bin/sh", `exec "${python}" -I "${FIXTURE}" "DeskOS mode window"`, ""].join("\n"),
      );
      chmodSync(app, 0o755);
      const monitors = await os.listMonitors();
      if (!monitors.ok) throw new Error(monitors.message);
      const monitorId = monitors.value[0]?.id ?? "";
      const run = (rect: { x: number; y: number; width: number; height: number }) =>
        os.openMode({
          id: "x11-test",
          placements: [{ monitorId, rect, open: { kind: "app", app } }],
        });
      const first = { x: 0, y: 0, width: 640, height: 800 };
      expect(await run(first)).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
      const find = async () => {
        const windows = await os.listWindows();
        if (!windows.ok) throw new Error(windows.message);
        return windows.value.filter((w) => w.title === "DeskOS mode window");
      };
      const placed = await find();
      expect(placed).toHaveLength(1);
      expect(placed[0]?.rect).toEqual(first);
      const second = { x: 640, y: 0, width: 640, height: 800 };
      expect(await run(second)).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
      const moved = await until(async () => {
        const now = await find();
        return now[0]?.rect.x === second.x ? now : undefined;
      });
      expect(moved.map((w) => w.id)).toEqual(placed.map((w) => w.id));
      expect(moved[0]?.rect).toEqual(second);
      await helper.request("close", { window: Number(moved[0]?.id) });
      await until(async () => ((await find()).length === 0 ? true : undefined));
    },
    SLOW,
  );

  it(
    "holds a hotkey, refuses it twice, hears it pressed, and lets it go",
    async () => {
      if (!ready) return;
      let pressed = 0;
      const first = await os.registerHotkey("Ctrl+Alt+Shift+F12", () => {
        pressed++;
      });
      expect(first.ok, first.ok ? "" : first.message).toBe(true);
      if (!first.ok) return;
      expect(await os.registerHotkey("Ctrl+Alt+Shift+F12", () => {})).toMatchObject({ ok: false });
      // Another X client holding the same grab: X answers BadAccess.
      const other = new HelperClient({
        name: "Linux helper",
        spawn: () => spawnPythonHelper(python, env),
        startFailure: linuxStartFailure,
        clock: systemClock,
        readyTimeoutMs: 20_000,
        onEvent: () => {},
        onExit: () => {},
      });
      try {
        await other.ready;
        const taken = await other
          .request("registerHotkey", {
            hotkey: 1,
            keysym: F12,
            modifiers: CONTROL | ALT | SHIFT,
          })
          .catch((e) => e);
        expect(taken).toMatchObject({ code: "taken" });
      } finally {
        other.close();
      }

      const press = spawn(
        python,
        [
          "-I",
          FIXTURE,
          "--press",
          String(F12),
          String(KEYSYM.Control_L),
          String(KEYSYM.Alt_L),
          String(KEYSYM.Shift_L),
        ],
        { env, stdio: "ignore" },
      );
      children.push(press);
      const code = await exited(press, 10_000);
      // 6: no libXtst, so no key can be pressed here.
      if (code === 6 && !required) {
        first.value.dispose();
        return;
      }
      expect(code).toBe(0);
      await until(async () => (pressed > 0 ? true : undefined));
      expect(pressed).toBe(1);

      first.value.dispose();
      const again = await os.registerHotkey("Ctrl+Alt+Shift+F12", () => {});
      expect(again.ok).toBe(true);
      if (again.ok) again.value.dispose();
    },
    SLOW,
  );

  // The shared suite against X11 for real (M3-T05). Without Xvfb the env is
  // empty: it then runs with no session, where everything is "not supported".
  osAdapterContract("Linux on Xvfb", () => new LinuxOsAdapter({ configDir: tmp, home: tmp, env }), {
    cleanup: (a) => a.close?.(),
    timeout: SLOW,
    // A private display, so any key is safe; F24 is on no X keymap.
    hotkey: "Ctrl+Alt+Shift+F11",
  });
});
