import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorSchema, systemClock, windowInfoSchema } from "@deskos/core";
import { HelperClient } from "@deskos/os-helper";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnPowerShellHelper, windowsStartFailure } from "./powershell.ts";
import { WindowsOsAdapter } from "./windows-os-adapter.ts";

/**
 * The real helper on a real Windows machine. The first block only reads,
 * and binds for a moment a hotkey no keyboard has, so it runs everywhere
 * Windows does (CI included). The second opens and moves a window of its
 * own, so it runs only when asked: DESKOS_DESK_TESTS=1.
 */

const onWindows = process.platform === "win32";
const SLOW = 90_000;

describe.runIf(onWindows)("the Windows helper on this machine", () => {
  let os: WindowsOsAdapter;
  let configDir: string;

  beforeAll(() => {
    configDir = mkdtempSync(path.join(tmpdir(), "deskos-win-"));
    os = new WindowsOsAdapter({ configDir });
  });

  afterAll(async () => {
    await os.close();
    rmSync(configDir, { recursive: true, force: true });
  });

  it(
    "reads the monitors and the open windows",
    async () => {
      const monitors = await os.listMonitors();
      // A runner with no desktop session may have no monitor: that is an answer too.
      if (!monitors.ok) {
        expect(monitors.message.length).toBeGreaterThan(0);
        return;
      }
      for (const m of monitors.value) expect(monitorSchema.safeParse(m).success, m.id).toBe(true);
      const windows = await os.listWindows();
      expect(windows.ok).toBe(true);
      if (!windows.ok) return;
      const ids = new Set(monitors.value.map((m) => m.id));
      for (const w of windows.value) {
        expect(windowInfoSchema.safeParse(w).success, JSON.stringify(w)).toBe(true);
        expect(ids.has(w.monitorId), w.monitorId).toBe(true);
      }
    },
    SLOW,
  );

  it(
    "binds, refuses twice, and frees a hotkey no keyboard has",
    async () => {
      const first = await os.registerHotkey("Ctrl+Alt+Shift+F23", () => {});
      if (!first.ok) {
        // Only Windows' own reasons, never a broken helper.
        expect(first.message).not.toMatch(/helper/);
        return;
      }
      expect(await os.registerHotkey("Ctrl+Alt+Shift+F23", () => {})).toMatchObject({ ok: false });
      first.value.dispose();
      const again = await os.registerHotkey("Ctrl+Alt+Shift+F23", () => {});
      expect(again.ok).toBe(true);
      if (again.ok) again.value.dispose();
    },
    SLOW,
  );

  it(
    "finds programs on the owner's PATH and nowhere else",
    async () => {
      const helper = new HelperClient({
        name: "Windows helper",
        spawn: spawnPowerShellHelper,
        startFailure: windowsStartFailure,
        clock: systemClock,
        readyTimeoutMs: SLOW,
        onEvent: () => {},
        onExit: () => {},
      });
      try {
        await helper.ready;
        expect(await helper.request("findExe", { name: "deskos-no-such-tool" })).toBeNull();
        expect(await helper.request("findExe", { name: "..\\cmd" })).toBeNull();
        const cmd = await helper.request("findExe", { name: "cmd" });
        expect(String(cmd).toLowerCase()).toMatch(/\\system32\\cmd\.exe$/);
      } finally {
        helper.close();
      }
    },
    SLOW,
  );
});

const deskTests = onWindows && process.env.DESKOS_DESK_TESTS === "1";

describe.runIf(deskTests)("the real desk (DESKOS_DESK_TESTS=1)", () => {
  it(
    "starts apps with the owner's environment, not the daemon's",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "deskos-env-"));
      const dump = path.join(dir, "env.txt");
      // The helper swaps its environment for the owner's normal one when it starts.
      process.env.DESKOS_LEAK_PROBE = "leaked";
      const helper = new HelperClient({
        name: "Windows helper",
        spawn: spawnPowerShellHelper,
        startFailure: windowsStartFailure,
        clock: systemClock,
        readyTimeoutMs: SLOW,
        onEvent: () => {},
        onExit: () => {},
      });
      try {
        await helper.ready;
        await helper.request("launch", {
          file: "cmd.exe",
          params: `/d /c set > "${dump}"`,
          cwd: dir,
        });
        let text = "";
        for (let i = 0; i < 50 && !/^PATH=/im.test(text); i++) {
          await new Promise((r) => setTimeout(r, 100));
          text = existsSync(dump) ? readFileSync(dump, "utf8") : "";
        }
        expect(text).toMatch(/^APPDATA=/im);
        expect(text).not.toMatch(/DESKOS_LEAK_PROBE/i);
        expect(text).not.toMatch(/^npm_/im);
      } finally {
        delete process.env.DESKOS_LEAK_PROBE;
        helper.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    SLOW,
  );

  it(
    "opens a folder window, places it, finds it again, and closes it",
    async () => {
      const folder = mkdtempSync(path.join(tmpdir(), "deskos placement "));
      const os = new WindowsOsAdapter({ configDir: folder });
      const helper = new HelperClient({
        name: "Windows helper",
        spawn: spawnPowerShellHelper,
        startFailure: windowsStartFailure,
        clock: systemClock,
        readyTimeoutMs: SLOW,
        onEvent: () => {},
        onExit: () => {},
      });
      try {
        const monitors = await os.listMonitors();
        if (!monitors.ok) throw new Error(monitors.message);
        const m = monitors.value.find((x) => x.primary) ?? monitors.value[0];
        if (!m) throw new Error("no monitor");
        const wa = m.workArea;
        const left = { x: wa.x, y: wa.y, width: Math.round(wa.width / 2), height: wa.height };
        const open = { kind: "folder" as const, path: folder };
        const first = await os.openMode({
          id: "desk-test",
          placements: [{ monitorId: m.id, rect: left, open }],
        });
        expect(first).toMatchObject({ ok: true, value: [{ index: 0, result: { ok: true } }] });
        const listed = await os.listWindows();
        const mine = listed.ok
          ? listed.value.filter(
              (w) =>
                w.open?.kind === "folder" && w.open.path.toLowerCase() === folder.toLowerCase(),
            )
          : [];
        expect(mine).toHaveLength(1);
        expect(mine[0]?.rect).toEqual(left);
        // Again: the same window moves; no second one opens (F2 AC4).
        const right = { ...left, x: wa.x + wa.width - left.width };
        await os.openMode({
          id: "desk-test",
          placements: [{ monitorId: m.id, rect: right, open }],
        });
        const again = await os.listWindows();
        const now = again.ok ? again.value.filter((w) => w.id === mine[0]?.id) : [];
        expect(now[0]?.rect).toEqual(right);
        await helper.ready;
        await helper.request("close", { hwnd: Number(mine[0]?.id) });
      } finally {
        helper.close();
        await os.close();
        rmSync(folder, { recursive: true, force: true });
      }
    },
    SLOW,
  );
});
