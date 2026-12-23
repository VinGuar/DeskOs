import type { Monitor, ResolvedMode } from "@deskos/core";
import { describe, expect, it } from "vitest";
import { DEFAULT_MONITOR, FakeOsAdapter } from "./fake-os-adapter.ts";

const rect = { x: 0, y: 0, width: 960, height: 1040 };
const second: Monitor = {
  id: "m2",
  primary: false,
  bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
  workArea: { x: 1920, y: 0, width: 1920, height: 1080 },
  scale: 1,
};

const mode: ResolvedMode = {
  id: "focus",
  placements: [
    { monitorId: "m1", rect, open: { kind: "app", app: "editor", path: "/work/notes" } },
    { monitorId: "m1", desktop: 1, rect, open: { kind: "url", url: "http://localhost:3000/" } },
    { monitorId: "m2", rect, open: { kind: "deskos", view: "dashboard" } },
  ],
};

describe("FakeOsAdapter", () => {
  it("records mode activation as an exact ordered list of calls", async () => {
    const os = new FakeOsAdapter({ monitors: [DEFAULT_MONITOR, second] });
    const result = await os.openMode(mode);
    expect(result).toEqual({
      ok: true,
      value: [
        { index: 0, result: { ok: true, value: undefined } },
        { index: 1, result: { ok: true, value: undefined } },
        { index: 2, result: { ok: true, value: undefined } },
      ],
    });
    expect(os.calls).toEqual([
      { op: "openMode", modeId: "focus" },
      { op: "open", index: 0, monitorId: "m1", target: "app:editor:/work/notes" },
      { op: "open", index: 1, monitorId: "m1", desktop: 1, target: "url:http://localhost:3000/" },
      { op: "open", index: 2, monitorId: "m2", target: "deskos:dashboard" },
    ]);
  });

  it("reports unsupported and missing pieces per placement, never throwing", async () => {
    const os = new FakeOsAdapter({ capabilities: { virtualDesktops: false } });
    const result = await os.openMode(mode);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.map((r) => (r.result.ok ? "ok" : r.result.reason))).toEqual([
      "ok",
      "unsupported",
      "failed",
    ]);
    const noLayout = new FakeOsAdapter({ capabilities: { windowLayout: false } });
    const r2 = await noLayout.openMode({ id: "x", placements: [mode.placements[0] as never] });
    expect(r2.ok && r2.value[0]?.result).toMatchObject({
      ok: false,
      reason: "unsupported",
      message: "window placement is not supported on fake",
    });
    expect(await os.openMode({ id: "", placements: [] } as ResolvedMode)).toMatchObject({
      ok: false,
      reason: "failed",
    });
  });

  it("binds hotkeys by normalized combo and unbinds them once", async () => {
    const os = new FakeOsAdapter();
    let hits = 0;
    const r = await os.registerHotkey("alt+ctrl+1", () => hits++);
    if (!r.ok) throw new Error(r.message);
    expect(os.press("Ctrl+Alt+1")).toBe(true);
    expect(hits).toBe(1);
    expect(await os.registerHotkey("Ctrl+Alt+1", () => {})).toMatchObject({
      ok: false,
      message: "Ctrl+Alt+1 is already registered",
    });
    expect(await os.registerHotkey("nonsense", () => {})).toMatchObject({
      ok: false,
      reason: "failed",
    });
    r.value.dispose();
    r.value.dispose();
    expect(os.press("Ctrl+Alt+1")).toBe(false);
    expect(os.hotkeys).toEqual([]);
    expect(os.calls.filter((c) => c.op === "unregisterHotkey")).toHaveLength(1);
  });

  it("every capability can be switched off and answers unsupported", async () => {
    const os = new FakeOsAdapter({
      capabilities: {
        hotkeys: false,
        monitors: false,
        notifications: false,
        focusWindow: false,
        windowList: false,
      },
    });
    expect(await os.registerHotkey("Ctrl+1", () => {})).toMatchObject({ reason: "unsupported" });
    expect(await os.listMonitors()).toMatchObject({ reason: "unsupported" });
    expect(await os.notify({ title: "Hi" })).toMatchObject({ reason: "unsupported" });
    expect(await os.focusWindow({ id: "w1" })).toMatchObject({ reason: "unsupported" });
    expect(await os.listWindows()).toMatchObject({ reason: "unsupported" });
    expect(os.capabilities()).toMatchObject({ hotkeys: false, windowLayout: true });
    expect(os.calls).toEqual([]);
  });

  it("lists the windows it was given, as copies, and injects failures", async () => {
    const editor = {
      id: "w1",
      app: "editor",
      monitorId: "m1",
      rect: { x: 0, y: 0, width: 960, height: 1040 },
      open: { kind: "folder" as const, path: "/home/me/code" },
    };
    const os = new FakeOsAdapter({ windows: [editor] });
    const first = await os.listWindows();
    expect(first).toEqual({ ok: true, value: [editor] });
    if (first.ok) (first.value[0] as { app: string }).app = "changed";
    expect(await os.listWindows()).toEqual({ ok: true, value: [editor] });
    os.setWindows([]);
    expect(await os.listWindows()).toEqual({ ok: true, value: [] });
    os.failNext("listWindows");
    expect(await os.listWindows()).toMatchObject({ ok: false, reason: "failed" });
    expect(() => os.setWindows([{ ...editor, rect: { ...editor.rect, width: 0 } }])).toThrow();
  });

  it("lists monitors, reports changes, and injects failures", async () => {
    const os = new FakeOsAdapter({ configDir: "cfg" });
    expect(os.configDir()).toBe("cfg");
    expect(await os.listMonitors()).toEqual({ ok: true, value: [DEFAULT_MONITOR] });
    const seen: string[][] = [];
    const sub = os.onMonitorsChanged((ms) => seen.push(ms.map((m) => m.id)));
    os.setMonitors([DEFAULT_MONITOR, second]);
    sub.dispose();
    os.setMonitors([second]);
    expect(seen).toEqual([["m1", "m2"]]);
    os.failNext("listMonitors");
    expect(await os.listMonitors()).toMatchObject({ ok: false, reason: "failed" });
    expect(await os.listMonitors()).toMatchObject({ ok: true });
    os.failNext("notify");
    expect(await os.notify({ title: "Build done" })).toMatchObject({ ok: false });
    expect(await os.notify({ title: "Build done", body: "All green" })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await os.notify({ title: "" })).toMatchObject({ ok: false, reason: "failed" });
    expect(os.notifications).toEqual([{ title: "Build done", body: "All green" }]);
    os.failNext("focusWindow");
    expect(await os.focusWindow({ id: "w9" })).toMatchObject({ ok: false });
    expect(await os.focusWindow({ id: "w9" })).toMatchObject({ ok: true });
    os.failNext("openMode");
    expect(await os.openMode(mode)).toMatchObject({ ok: false, reason: "failed" });
    os.failNext("registerHotkey");
    expect(await os.registerHotkey("Ctrl+2", () => {})).toMatchObject({ ok: false });
  });
});
