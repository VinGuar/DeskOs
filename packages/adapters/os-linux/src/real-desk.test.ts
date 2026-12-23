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
import { type RawWindow, type WindowList, windowListSchema } from "./protocol.ts";
import { linuxStartFailure, spawnPythonHelper } from "./python.ts";
import { realSystem, which } from "./system.ts";

/**
 * helper.py on a real X server: a private Xvfb display, so it never touches
 * the desk of whoever runs it. Twice: bare (no window manager: the Xlib
 * paths) and under openbox (EWMH: frames, focus, close, virtual desktops).
 * Linux only. Missing pieces (Xvfb, openbox, python3, libX11) skip the
 * tests, unless DESKOS_REQUIRE_X=1 (CI's ubuntu job), where they fail.
 */

const onLinux = process.platform === "linux";
const required = process.env.DESKOS_REQUIRE_X === "1";
const SLOW = 60_000;
const FIXTURE = fileURLToPath(new URL("./helper/window.fixture.py", import.meta.url));
const F12 = 0xffc9;
const KEYSYM = { Control_L: 0xffe3, Alt_L: 0xffe9, Shift_L: 0xffe1 };
const SCREEN = { x: 0, y: 0, width: 1280, height: 800 };

type Rect = { x: number; y: number; width: number; height: number };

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

/** Reads until `done` holds or time runs out; returns the last value, for the assertion to show. */
async function settle<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const sameRect = (a: Rect | undefined, b: Rect) =>
  a !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function xSuite(name: string, withWm: boolean): void {
  describe.runIf(onLinux)(name, () => {
    let server: ChildProcess | null = null;
    let env: Record<string, string> = {};
    let python = "python3";
    let ready = false;
    let tmp: string;
    let os: LinuxOsAdapter;
    let helper: HelperClient;
    const children: ChildProcess[] = [];

    const newHelper = () =>
      new HelperClient({
        name: "Linux helper",
        spawn: () => spawnPythonHelper(python, env),
        startFailure: linuxStartFailure,
        clock: systemClock,
        readyTimeoutMs: 20_000,
        onEvent: () => {},
        onExit: () => {},
      });

    const list = async (): Promise<WindowList> =>
      windowListSchema.parse(await helper.request("windows", {}));
    const rawWindow = async (id: number): Promise<RawWindow | undefined> =>
      (await list()).windows.find((w) => w.id === id);

    async function openWindow(
      title: string,
      timeoutMs = 10_000,
    ): Promise<{ child: ChildProcess; id: number }> {
      const child = spawn(python, ["-I", FIXTURE, title, "40", "40", "400", "300"], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      children.push(child);
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const stdout = child.stdout as NodeJS.ReadableStream;
      const line = await readLine(stdout, timeoutMs).catch((err) => {
        child.kill();
        throw new Error(`${err} exit code ${child.exitCode}, stderr ${JSON.stringify(stderr)}`);
      });
      const id = (JSON.parse(line) as { window: number }).window;
      // A window manager takes a moment to list a new window.
      await settle(
        () => rawWindow(id),
        (w) => w !== undefined,
      );
      return { child, id };
    }

    /**
     * openbox gives its name early in its start, and a window opened before it
     * has finished can stay unmapped for good (CI runs 51246651708 and
     * 51248272601). It is ready once it has mapped a window, so open throwaway ones.
     */
    async function windowManagerMaps(): Promise<void> {
      let last: unknown;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const { child, id } = await openWindow("DeskOS probe", 4_000);
          child.kill();
          const gone = await settle(
            () => rawWindow(id),
            (w) => w === undefined,
          );
          expect(gone).toBeUndefined();
          return;
        } catch (err) {
          last = err;
        }
      }
      throw last;
    }

    beforeAll(async () => {
      tmp = mkdtempSync(path.join(tmpdir(), "deskos-x11-"));
      const tools = {
        Xvfb: which(realSystem, "Xvfb", process.env),
        python3: which(realSystem, "python3", process.env),
        openbox: withWm ? which(realSystem, "openbox", process.env) : "",
      };
      const missing = Object.entries(tools).filter(([, v]) => v === null);
      if (missing.length > 0) {
        if (required) throw new Error(`Missing: ${missing.map(([k]) => k).join(", ")}`);
        return;
      }
      python = tools.python3 as string;
      // -displayfd: Xvfb picks a free display and writes its number on fd 3.
      const xvfb = spawn(
        tools.Xvfb as string,
        ["-displayfd", "3", "-screen", "0", "1280x800x24", "-nolisten", "tcp"],
        // stderr ignored: xkbcomp's warnings could fill an unread pipe and stall the server.
        { stdio: ["ignore", "ignore", "ignore", "pipe"] },
      );
      server = xvfb;
      const display = await readLine(xvfb.stdio[3] as NodeJS.ReadableStream, 15_000);
      env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmp, DISPLAY: `:${display}` };
      os = new LinuxOsAdapter({ configDir: tmp, home: tmp, env });
      helper = newHelper();
      try {
        await helper.ready;
      } catch (err) {
        // Only a missing libX11 is an excuse; a helper that does not start is a bug.
        if (required || !/libX11/.test(String(err))) throw err;
        return;
      }
      if (withWm) {
        children.push(spawn(tools.openbox as string, [], { env, stdio: "ignore" }));
        const ping = await settle(
          async () => (await helper.request("ping", {})) as { wm: string | null },
          (p) => p.wm !== null,
          15_000,
        );
        expect(ping.wm).toBe("Openbox");
        await windowManagerMaps();
      }
      ready = true;
    }, SLOW);

    afterAll(async () => {
      helper?.close();
      await os?.close();
      for (const child of children) child.kill();
      server?.kill();
      if (server) await exited(server, 10_000).catch(() => null);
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
        // No panels either way.
        expect(m).toMatchObject({ primary: true, bounds: SCREEN, workArea: SCREEN, scale: 1 });
      },
      SLOW,
    );

    it(
      "lists, places, focuses, and closes a window",
      async () => {
        if (!ready) return;
        const { child, id } = await openWindow("DeskOS test window");
        const all = await list();
        expect(all.managed).toBe(withWm);
        expect(all.windows.find((w) => w.id === id)).toMatchObject({
          pid: child.pid,
          wmClass: ["deskos-fixture", "DeskosFixture"],
          title: "DeskOS test window",
          viewable: true,
          managed: withWm,
          // A window manager places new windows where it likes.
          ...(withWm ? { desktop: 0 } : { rect: { x: 40, y: 40, width: 400, height: 300 } }),
        });
        const windows = await os.listWindows();
        expect(windows.ok, windows.ok ? "" : windows.message).toBe(true);
        if (!windows.ok) return;
        const mine = windows.value.find((w) => w.id === String(id));
        expect(windowInfoSchema.safeParse(mine).success).toBe(true);
        expect(mine).toMatchObject({ app: "DeskosFixture", title: "DeskOS test window" });

        // The frame included: what the owner sees lands on the rectangle.
        const rect = { x: 200, y: 120, width: 640, height: 480 };
        expect(await helper.request("place", { window: id, rect, raise: true })).toBeNull();
        const moved = await settle(
          () => rawWindow(id),
          (w) => sameRect(w?.rect, rect),
        );
        expect(moved?.rect).toEqual(rect);

        expect(await os.focusWindow({ id: String(id) })).toMatchObject({ ok: true });
        if (withWm) expect((await list()).active).toBe(id);
        expect(await os.focusWindow({ id: "99999999" })).toMatchObject({ ok: false });
        expect(
          await helper.request("place", { window: 99999999, rect }).catch((e) => e),
        ).toMatchObject({ code: "gone" });
        expect(await helper.request("nope", {}).catch((e) => e)).toMatchObject({
          code: "unknown_op",
        });

        // Bare: WM_DELETE_WINDOW to the window. Managed: _NET_CLOSE_WINDOW to the window manager.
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
        const run = (rect: Rect, desktop?: number) =>
          os.openMode({
            id: "x11-test",
            placements: [
              {
                monitorId,
                rect,
                open: { kind: "app", app },
                ...(desktop === undefined ? {} : { desktop }),
              },
            ],
          });
        const find = async () => {
          const windows = await os.listWindows();
          if (!windows.ok) throw new Error(windows.message);
          return windows.value.filter((w) => w.title === "DeskOS mode window");
        };
        const first = { x: 0, y: 0, width: 640, height: 800 };
        expect(await run(first)).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
        const placed = await settle(find, (w) => sameRect(w[0]?.rect, first));
        expect(placed).toHaveLength(1);
        expect(placed[0]?.rect).toEqual(first);
        const second = { x: 640, y: 0, width: 640, height: 800 };
        expect(await run(second)).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
        const moved = await settle(find, (w) => sameRect(w[0]?.rect, second));
        expect(moved.map((w) => w.id)).toEqual(placed.map((w) => w.id));
        expect(moved[0]?.rect).toEqual(second);
        const id = Number(moved[0]?.id);
        if (withWm) {
          // A placement one desktop over: the same window moves there and leaves this one.
          expect(await run(second, 1)).toMatchObject({
            ok: true,
            value: [{ result: { ok: true } }],
          });
          const away = await settle(
            () => rawWindow(id),
            (w) => w?.desktop === 1,
          );
          expect(away?.desktop).toBe(1);
          expect(await find()).toHaveLength(0);
        } else {
          // No window manager, no desktops.
          expect(await run(second, 1)).toMatchObject({
            ok: true,
            value: [{ result: { ok: false, reason: "unsupported" } }],
          });
        }
        await helper.request("close", { window: id });
        const gone = await settle(
          () => rawWindow(id),
          (w) => w === undefined,
        );
        expect(gone).toBeUndefined();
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
        expect(await os.registerHotkey("Ctrl+Alt+Shift+F12", () => {})).toMatchObject({
          ok: false,
        });
        // Another X client asking for the same grab: X answers BadAccess.
        const other = newHelper();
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
        await settle(
          async () => pressed,
          (n) => n > 0,
        );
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
    osAdapterContract(
      `Linux on Xvfb${withWm ? " with openbox" : ""}`,
      () => new LinuxOsAdapter({ configDir: tmp, home: tmp, env }),
      {
        cleanup: (a) => a.close?.(),
        timeout: SLOW,
        // A private display, so any key is safe; F24 is on no X keymap.
        hotkey: "Ctrl+Alt+Shift+F11",
      },
    );
  });
}

xSuite("helper.py on a bare Xvfb display", false);
xSuite("helper.py on Xvfb with openbox", true);
