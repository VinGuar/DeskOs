import { describe, expect, it } from "vitest";
import {
  failed,
  type Monitor,
  type OsAdapter,
  type OsCapabilities,
  ok,
  type PlacementReport,
  unsupported,
} from "../os/os-adapter.ts";
import { activateMode, describeOpen } from "./activation.ts";
import { type Mode, modeSchema } from "./mode.ts";

const monitor: Monitor = {
  id: "m1",
  primary: true,
  bounds: { x: 0, y: 0, width: 1000, height: 800 },
  workArea: { x: 0, y: 0, width: 1000, height: 800 },
  scale: 1,
};

const ALL: OsCapabilities = {
  hotkeys: true,
  windowLayout: true,
  virtualDesktops: true,
  monitors: true,
  notifications: true,
  focusWindow: true,
  windowList: true,
};

/** Just enough adapter to steer each path. */
function stub(over: Partial<OsAdapter> & { caps?: Partial<OsCapabilities> } = {}): OsAdapter {
  const { caps, ...rest } = over;
  return {
    platform: "fake",
    capabilities: () => ({ ...ALL, ...caps }),
    configDir: () => "x",
    registerHotkey: async () => unsupported("hotkeys", "fake"),
    openMode: async (m) =>
      ok(m.placements.map((_, index): PlacementReport => ({ index, result: ok() }))),
    focusWindow: async () => ok(),
    listMonitors: async () => ok([monitor]),
    listWindows: async () => ok([]),
    onMonitorsChanged: () => ({ dispose: () => {} }),
    notify: async () => ok(),
    ...rest,
  };
}

const mode: Mode = modeSchema.parse({
  id: "deep-work",
  layout: [
    { monitor: 1, zone: "left", open: [{ app: "editor", path: "/code" }, { terminal: "/code" }] },
    {
      monitor: 2,
      zone: { x: 0, y: 0, width: 0.5, height: 1 },
      open: [{ url: "http://localhost:3000" }],
    },
  ],
});

describe("activateMode", () => {
  it("opens every placement and says how the layout was fitted", async () => {
    const r = await activateMode(stub(), mode);
    expect(r).toEqual({
      modeId: "deep-work",
      status: "opened",
      message: "Opened 3 of 3.",
      notes: ["Monitor 2 is not connected: its windows open on desktop 2 of monitor 1."],
      items: [
        { entry: 0, monitor: 1, zone: "left", target: "editor: /code", status: "opened" },
        { entry: 0, monitor: 1, zone: "left", target: "Terminal in /code", status: "opened" },
        { entry: 1, monitor: 2, zone: "custom", target: "http://localhost:3000", status: "opened" },
      ],
    });
  });

  it("reports each placement the OS could not do, without throwing (F2 AC3)", async () => {
    const os = stub({
      openMode: async () =>
        ok([
          { index: 0, result: ok() },
          { index: 1, result: unsupported("terminals", "fake") },
        ]),
    });
    const r = await activateMode(os, mode);
    expect(r.status).toBe("partial");
    expect(r.message).toBe("Opened 1 of 3. 1 not supported on this OS. 1 failed.");
    expect(r.items.map((i) => [i.status, i.message])).toEqual([
      ["opened", undefined],
      ["unsupported", "terminals is not supported on fake"],
      ["failed", "the adapter did not report on it"],
    ]);
    const none = await activateMode(
      stub({
        openMode: async (m) =>
          ok(m.placements.map((_, index) => ({ index, result: unsupported("x", "fake") }))),
      }),
      mode,
    );
    expect(none).toMatchObject({
      status: "unsupported",
      message: "Opened 0 of 3. 3 not supported on this OS.",
    });
    const broken = await activateMode(
      stub({
        openMode: async (m) =>
          ok(m.placements.map((_, index) => ({ index, result: failed("no") }))),
      }),
      mode,
    );
    expect(broken.status).toBe("failed");
  });

  it("answers unsupported as a whole when the OS cannot place windows or read monitors", async () => {
    expect(await activateMode(stub({ caps: { windowLayout: false } }), mode)).toEqual({
      modeId: "deep-work",
      status: "unsupported",
      message: "Not supported on this OS: opening and placing windows.",
      notes: [],
      items: [],
    });
    expect(await activateMode(stub({ caps: { monitors: false } }), mode)).toMatchObject({
      status: "unsupported",
      message: "Not supported on this OS: reading the monitor layout.",
    });
    expect(
      await activateMode(stub({ listMonitors: async () => unsupported("monitors", "fake") }), mode),
    ).toMatchObject({ status: "unsupported" });
    expect(
      await activateMode(stub({ openMode: async () => unsupported("modes", "fake") }), mode),
    ).toMatchObject({
      status: "unsupported",
      notes: ["Monitor 2 is not connected: its windows open on desktop 2 of monitor 1."],
    });
  });

  it("turns failures and exceptions into a failed result", async () => {
    expect(
      await activateMode(stub({ listMonitors: async () => failed("display server gone") }), mode),
    ).toEqual({
      modeId: "deep-work",
      status: "failed",
      message: "The mode did not open: display server gone.",
      notes: [],
      items: [],
    });
    expect(await activateMode(stub({ listMonitors: async () => ok([]) }), mode)).toMatchObject({
      status: "failed",
      message: "The mode did not open: no monitor is connected.",
    });
    const throwing = stub({
      openMode: async () => {
        throw new Error("adapter bug");
      },
    });
    expect(await activateMode(throwing, mode)).toMatchObject({
      status: "failed",
      message: "The mode did not open: adapter bug.",
    });
  });

  it("describes every kind of target", () => {
    expect(describeOpen({ kind: "app", app: "editor" })).toBe("editor");
    expect(describeOpen({ kind: "folder", path: "/f" })).toBe("Folder /f");
    expect(describeOpen({ kind: "deskos", view: "queue" })).toBe("DeskOS queue");
  });
});
