import { activateMode, captureLayout, type Monitor, modeSchema } from "@deskos/core";
import { describe, expect, it } from "vitest";
import { DEFAULT_MONITOR, FakeOsAdapter } from "./fake-os-adapter.ts";

// SPEC 4.7's example mode.
const deepWork = modeSchema.parse({
  id: "deep-work",
  layout: [
    { monitor: 1, zone: "full", open: [{ app: "editor", path: "~/code/mysaas" }] },
    { monitor: 2, zone: "left", open: [{ url: "http://localhost:3000" }] },
    { monitor: 2, zone: "right", open: [{ app: "terminal", cwd: "~/code/mysaas" }] },
    { monitor: 3, zone: "full", open: [{ deskos: "dashboard" }] },
  ],
  hotkey: "Ctrl+Alt+1",
});

const second: Monitor = {
  id: "m2",
  primary: false,
  bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
  workArea: { x: 1920, y: 0, width: 1920, height: 1080 },
  scale: 1,
};

describe("mode activation through the fake adapter", () => {
  it("makes exactly the expected calls, in order (F2 AC1)", async () => {
    const os = new FakeOsAdapter({ monitors: [DEFAULT_MONITOR, second] });
    const r = await activateMode(os, deepWork);
    expect(os.calls).toEqual([
      { op: "listMonitors" },
      { op: "openMode", modeId: "deep-work" },
      { op: "open", index: 0, monitorId: "m1", desktop: 0, target: "app:editor:~/code/mysaas" },
      { op: "open", index: 1, monitorId: "m2", desktop: 0, target: "url:http://localhost:3000" },
      { op: "open", index: 2, monitorId: "m2", desktop: 0, target: "terminal:~/code/mysaas" },
      { op: "open", index: 3, monitorId: "m1", desktop: 1, target: "deskos:dashboard" },
    ]);
    expect(r.status).toBe("opened");
    expect(r.notes).toEqual([
      "Monitor 3 is not connected: its windows open on desktop 2 of monitor 1.",
    ]);
  });

  it("shows unsupported pieces instead of throwing when a capability is off (F2 AC3)", async () => {
    const os = new FakeOsAdapter({ capabilities: { virtualDesktops: false } });
    const r = await activateMode(os, deepWork);
    expect(r.status).toBe("opened");
    expect(r.notes).toHaveLength(2);
    const none = new FakeOsAdapter({ capabilities: { windowLayout: false } });
    expect(await activateMode(none, deepWork)).toMatchObject({
      status: "unsupported",
      message: "Not supported on this OS: opening and placing windows.",
    });
    expect(none.calls).toEqual([]);
  });

  it("captures the layout the fake reports and activates it again", async () => {
    const os = new FakeOsAdapter({
      windows: [
        {
          id: "w1",
          app: "editor",
          monitorId: "m1",
          rect: { x: 0, y: 0, width: 960, height: 1040 },
          open: { kind: "folder", path: "/code" },
        },
      ],
    });
    const windows = await os.listWindows();
    const monitors = await os.listMonitors();
    if (!windows.ok || !monitors.ok) throw new Error("fake failed");
    const { mode } = captureLayout("captured", windows.value, monitors.value);
    expect(mode?.layout).toEqual([{ monitor: 1, zone: "left", open: [{ folder: "/code" }] }]);
    if (!mode) return;
    const r = await activateMode(os, mode);
    expect(r.items).toEqual([
      { entry: 0, monitor: 1, zone: "left", target: "Folder /code", status: "opened" },
    ]);
  });
});
