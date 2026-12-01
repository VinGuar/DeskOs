import { describe, expect, it } from "vitest";
import { failed, ok, parseHotkey, resolvedModeSchema, unsupported } from "./os-adapter.ts";

describe("parseHotkey", () => {
  it.each([
    ["Ctrl+Alt+1", "Ctrl+Alt+1"],
    ["alt+ctrl+1", "Ctrl+Alt+1"],
    ["Cmd+Shift+k", "Shift+Meta+K"],
    ["option + space", "Alt+Space"],
    ["Win+F12", "Meta+F12"],
    ["control+shift+pagedown", "Ctrl+Shift+PageDown"],
    ["Super+F24", "Meta+F24"],
  ])("%s normalizes to %s", (input, combo) => {
    expect(parseHotkey(input).combo).toBe(combo);
  });

  it("splits modifiers and key in a fixed order", () => {
    expect(parseHotkey("shift+meta+ctrl+alt+a")).toEqual({
      modifiers: ["Ctrl", "Alt", "Shift", "Meta"],
      key: "A",
      combo: "Ctrl+Alt+Shift+Meta+A",
    });
  });

  it.each([
    ["", /no key/],
    ["Ctrl+Alt", /no key/],
    ["A", /needs a modifier/],
    ["Ctrl+A+B", /more than one key/],
    ["Ctrl+Ctrl+A", /repeats/],
    ["Ctrl+F25", /not recognized/],
    ["Ctrl+Hyper", /not recognized/],
    ["Ctrl+é", /not recognized/],
  ])("rejects %j", (input, message) => {
    expect(() => parseHotkey(input)).toThrow(message);
  });
});

describe("OsResult helpers", () => {
  it("build success, unsupported, and failure values", () => {
    expect(ok()).toEqual({ ok: true, value: undefined });
    expect(ok([1])).toEqual({ ok: true, value: [1] });
    expect(unsupported("hotkeys", "linux")).toEqual({
      ok: false,
      reason: "unsupported",
      message: "hotkeys is not supported on linux",
    });
    expect(failed("boom")).toEqual({ ok: false, reason: "failed", message: "boom" });
  });
});

describe("resolvedModeSchema", () => {
  it("accepts every open target kind and rejects bad shapes", () => {
    const rect = { x: 0, y: 0, width: 100, height: 100 };
    const mode = {
      id: "focus",
      placements: [
        { monitorId: "m1", rect, open: { kind: "app", app: "editor", path: "/tmp/x" } },
        { monitorId: "m1", desktop: 1, rect, open: { kind: "url", url: "http://localhost:3000" } },
        { monitorId: "m1", rect, open: { kind: "folder", path: "/tmp" } },
        { monitorId: "m1", rect, open: { kind: "terminal", cwd: "/tmp" } },
        { monitorId: "m1", rect, open: { kind: "deskos", view: "dashboard" } },
      ],
    };
    expect(resolvedModeSchema.parse(mode)).toEqual(mode);
    expect(() =>
      resolvedModeSchema.parse({
        id: "x",
        placements: [
          { monitorId: "m1", rect: { ...rect, width: 0 }, open: { kind: "folder", path: "/" } },
        ],
      }),
    ).toThrow();
    expect(() =>
      resolvedModeSchema.parse({
        id: "x",
        placements: [{ monitorId: "m1", rect, open: { kind: "shell", command: "rm -rf /" } }],
      }),
    ).toThrow();
  });
});
