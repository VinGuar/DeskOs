import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorSchema, systemClock, windowInfoSchema } from "@deskos/core";
import { HelperClient, HelperError } from "@deskos/os-helper";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prepareHelper } from "./compile.ts";
import { samePath } from "./launch.ts";
import { macStartFailure, spawnMacHelper } from "./mac-helper.ts";
import { MacOsAdapter } from "./mac-os-adapter.ts";
import { appInfoSchema } from "./protocol.ts";

/**
 * The real helper on a real Mac: built with clang, then asked. The first
 * block only reads, and binds for a moment a hotkey few keyboards have, so
 * it runs on every Mac (CI included) and never shows the Accessibility
 * prompt. The second opens and moves a Finder window of its own, so it
 * runs only when asked: DESKOS_DESK_TESTS=1, with Accessibility access
 * for the app the tests run in.
 *
 * Without Apple's Command Line Tools the first block has nothing to ask and
 * passes, unless DESKOS_REQUIRE_MAC_HELPER=1 (CI's macOS job): there it fails.
 */

const onMac = process.platform === "darwin";
const required = process.env.DESKOS_REQUIRE_MAC_HELPER === "1";
/** The first build of the helper takes a while. */
const SLOW = 240_000;

function client(configDir: string): HelperClient {
  return new HelperClient({
    name: "Mac helper",
    spawn: () => spawnMacHelper(configDir),
    startFailure: macStartFailure,
    clock: systemClock,
    readyTimeoutMs: SLOW,
    onEvent: () => {},
    onExit: () => {},
  });
}

describe.runIf(onMac)("the Mac helper on this machine", () => {
  let configDir: string;
  let os: MacOsAdapter;
  /** False on a Mac without Apple's Command Line Tools: then the rest is moot. */
  let built = false;

  beforeAll(async () => {
    configDir = mkdtempSync(path.join(tmpdir(), "deskos-mac-"));
    os = new MacOsAdapter({ configDir, promptForAccess: false });
    try {
      await prepareHelper({ configDir });
      built = true;
    } catch (err) {
      if (required) throw err;
      // Only the missing tools are an excuse; a helper that does not compile is a bug.
      expect(err).toBeInstanceOf(HelperError);
      expect(err).toMatchObject({ code: "tools" });
    }
  }, SLOW);

  afterAll(async () => {
    await os.close();
    rmSync(configDir, { recursive: true, force: true });
  });

  it("builds once and keeps the build", async () => {
    if (!built) return;
    const started = Date.now();
    const file = await prepareHelper({ configDir });
    expect(existsSync(file)).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it(
    "reads the screens and the open windows",
    async () => {
      if (!built) return;
      const monitors = await os.listMonitors();
      // A Mac with no one logged in to the screen may have none: that is an answer too.
      if (!monitors.ok) {
        expect(monitors.message.length).toBeGreaterThan(0);
        return;
      }
      expect(monitors.value.filter((m) => m.primary)).toHaveLength(1);
      for (const m of monitors.value) expect(monitorSchema.safeParse(m).success, m.id).toBe(true);
      const windows = await os.listWindows();
      expect(windows.ok, windows.ok ? "" : windows.message).toBe(true);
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
    "binds, refuses twice, and frees a hotkey",
    async () => {
      if (!built) return;
      const first = await os.registerHotkey("Ctrl+Alt+Shift+F19", () => {});
      if (!first.ok) {
        // Only macOS's own reasons, never a broken helper.
        expect(first.message).not.toMatch(/helper/);
        return;
      }
      expect(await os.registerHotkey("Ctrl+Alt+Shift+F19", () => {})).toMatchObject({ ok: false });
      first.value.dispose();
      const again = await os.registerHotkey("Ctrl+Alt+Shift+F19", () => {});
      expect(again.ok).toBe(true);
      if (again.ok) again.value.dispose();
    },
    SLOW,
  );

  it(
    "finds apps by name, bundle id, and path, and nothing else",
    async () => {
      if (!built) return;
      const helper = client(configDir);
      try {
        await helper.ready;
        const finder = appInfoSchema.parse(await helper.request("findApp", { name: "finder" }));
        expect(finder.bundleId).toBe("com.apple.finder");
        expect(finder.path).toMatch(/\/Finder\.app$/);
        const byId = appInfoSchema.parse(
          await helper.request("findApp", { name: "com.apple.finder" }),
        );
        expect(byId.path).toBe(finder.path);
        const byPath = appInfoSchema.parse(await helper.request("findApp", { name: finder.path }));
        expect(byPath.bundleId).toBe("com.apple.finder");
        expect(await helper.request("findApp", { name: "deskos-no-such-app" })).toBeNull();
        expect(await helper.request("findApp", { name: "../Finder" })).toBeNull();
        expect(await helper.request("findApp", { name: "/System/Library" })).toBeNull();
        const browser = await helper.request("defaultBrowser", {});
        if (browser !== null) expect(appInfoSchema.safeParse(browser).success).toBe(true);
        expect(await helper.request("nope", {}).catch((e: unknown) => e)).toMatchObject({
          code: "unknown_op",
        });
      } finally {
        helper.close();
      }
    },
    SLOW,
  );
});

const deskTests = onMac && process.env.DESKOS_DESK_TESTS === "1";

describe.runIf(deskTests)("the real desk (DESKOS_DESK_TESTS=1)", () => {
  it(
    "opens a Finder window on its own folder, places it, moves the same one again, and closes it",
    async () => {
      // macOS reports folders by their real path (/private/var, not /var).
      const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "deskos-desk-")));
      const configDir = mkdtempSync(path.join(tmpdir(), "deskos-mac-"));
      const os = new MacOsAdapter({ configDir, promptForAccess: false });
      const helper = client(configDir);
      try {
        const monitors = await os.listMonitors();
        if (!monitors.ok) throw new Error(monitors.message);
        const primary = monitors.value.find((m) => m.primary);
        if (!primary) throw new Error("no primary screen");
        const area = primary.workArea;
        const first = { x: area.x + 40, y: area.y + 40, width: 640, height: 420 };
        const second = { x: area.x + 120, y: area.y + 80, width: 560, height: 400 };
        const open = { kind: "folder", path: folder } as const;
        const run = (rect: typeof first) =>
          os.openMode({ id: "desk-test", placements: [{ monitorId: primary.id, rect, open }] });
        expect(await run(first)).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
        const mine = async () => {
          const windows = await os.listWindows();
          if (!windows.ok) throw new Error(windows.message);
          return windows.value.filter(
            (w) => w.open?.kind === "folder" && samePath(w.open.path, folder),
          );
        };
        const placed = await mine();
        expect(placed).toHaveLength(1);
        expect(placed[0]?.rect).toEqual(first);
        expect(await run(second)).toMatchObject({ ok: true, value: [{ result: { ok: true } }] });
        const moved = await mine();
        expect(moved.map((w) => w.id)).toEqual(placed.map((w) => w.id));
        expect(moved[0]?.rect).toEqual(second);
        await helper.ready;
        await helper.request("close", { window: Number(moved[0]?.id) });
      } finally {
        helper.close();
        await os.close();
        rmSync(folder, { recursive: true, force: true });
        rmSync(configDir, { recursive: true, force: true });
      }
    },
    SLOW,
  );
});
