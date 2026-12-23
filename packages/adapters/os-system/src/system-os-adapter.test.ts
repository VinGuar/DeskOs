import path from "node:path";
import { describe, expect, it } from "vitest";
import { platformOf, SystemOsAdapter, userConfigDir } from "./system-os-adapter.ts";

describe("userConfigDir", () => {
  it("uses each platform's usual location", () => {
    expect(
      userConfigDir(
        "windows",
        { APPDATA: "C:\\Users\\a\\AppData\\Roaming" },
        "C:\\Users\\a",
        path.win32,
      ),
    ).toBe("C:\\Users\\a\\AppData\\Roaming\\DeskOS");
    expect(userConfigDir("windows", {}, "C:\\Users\\a", path.win32)).toBe(
      "C:\\Users\\a\\AppData\\Roaming\\DeskOS",
    );
    expect(userConfigDir("mac", {}, "/Users/a", path.posix)).toBe(
      "/Users/a/Library/Application Support/DeskOS",
    );
    expect(userConfigDir("linux", {}, "/home/a", path.posix)).toBe("/home/a/.config/deskos");
    expect(userConfigDir("linux", { XDG_CONFIG_HOME: "/xdg" }, "/home/a", path.posix)).toBe(
      "/xdg/deskos",
    );
  });

  it("DESKOS_HOME wins everywhere", () => {
    for (const platform of ["windows", "mac", "linux"] as const) {
      expect(userConfigDir(platform, { DESKOS_HOME: "/custom" }, "/home/a", path.posix)).toBe(
        "/custom",
      );
    }
  });

  it("maps Node platform names", () => {
    expect(platformOf("darwin")).toBe("mac");
    expect(platformOf("win32")).toBe("windows");
    expect(platformOf("linux")).toBe("linux");
    expect(platformOf("freebsd")).toBe("linux");
  });
});

describe("SystemOsAdapter", () => {
  it("knows its config dir and reports desktop actions as unsupported, never throwing", async () => {
    const os = new SystemOsAdapter({ platform: "linux", env: {}, home: path.resolve("home") });
    expect(os.platform).toBe("linux");
    expect(os.configDir()).toBe(path.join(path.resolve("home"), ".config", "deskos"));
    expect(Object.values(os.capabilities()).every((v) => v === false)).toBe(true);
    expect(await os.registerHotkey("Ctrl+1", () => {})).toMatchObject({
      ok: false,
      reason: "unsupported",
    });
    expect(await os.openMode({ id: "m", placements: [] })).toMatchObject({ reason: "unsupported" });
    expect(await os.focusWindow({ id: "w" })).toMatchObject({ reason: "unsupported" });
    expect(await os.listMonitors()).toMatchObject({ reason: "unsupported" });
    expect(await os.notify({ title: "x" })).toMatchObject({
      reason: "unsupported",
      message: "notifications is not supported on linux",
    });
    os.onMonitorsChanged(() => {}).dispose();
    expect(new SystemOsAdapter().platform).toBe(platformOf(process.platform));
  });
});
