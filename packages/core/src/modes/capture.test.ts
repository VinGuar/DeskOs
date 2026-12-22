import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Monitor, WindowInfo } from "../os/os-adapter.ts";
import { captureLayout, toOpenEntry, zoneOf } from "./capture.ts";
import { resolveLayout } from "./layout-resolver.ts";
import { modeSchema } from "./mode.ts";

const left: Monitor = {
  id: "left",
  primary: false,
  bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
  workArea: { x: -1920, y: 0, width: 1920, height: 1040 },
  scale: 1,
};
const main: Monitor = {
  id: "main",
  primary: true,
  bounds: { x: 0, y: 0, width: 2560, height: 1440 },
  workArea: { x: 0, y: 40, width: 2560, height: 1400 },
  scale: 1,
};

function win(
  over: Partial<WindowInfo> & Pick<WindowInfo, "id" | "monitorId" | "rect">,
): WindowInfo {
  return { app: "editor", ...over };
}

describe("zoneOf", () => {
  it("snaps to a named zone within the tolerance, else keeps fractions", () => {
    expect(zoneOf({ x: 0, y: 40, width: 2560, height: 1400 }, main)).toBe("full");
    expect(zoneOf({ x: 4, y: 44, width: 1270, height: 1390 }, main)).toBe("left");
    expect(zoneOf({ x: 1280, y: 40, width: 1280, height: 700 }, main)).toBe("top-right");
    expect(zoneOf({ x: 853, y: 40, width: 854, height: 1400 }, main)).toBe("center-third");
    expect(zoneOf({ x: 256, y: 180, width: 1280, height: 700 }, main)).toEqual({
      x: 0.1,
      y: 0.1,
      width: 0.5,
      height: 0.5,
    });
  });

  it("clips a window hanging off the edge, and refuses one off the monitor", () => {
    expect(zoneOf({ x: 2000, y: 40, width: 1000, height: 1400 }, main)).toEqual({
      x: 0.781,
      y: 0,
      width: 0.219,
      height: 1,
    });
    expect(zoneOf({ x: 3000, y: 40, width: 500, height: 500 }, main)).toBeNull();
  });
});

describe("toOpenEntry", () => {
  it("writes the config's short form, falling back to the app", () => {
    const base = win({ id: "w", monitorId: "main", rect: main.workArea });
    expect(toOpenEntry(base)).toEqual({ app: "editor" });
    expect(toOpenEntry({ ...base, open: { kind: "app", app: "editor", path: "/x" } })).toEqual({
      app: "editor",
      path: "/x",
    });
    expect(toOpenEntry({ ...base, open: { kind: "url", url: "https://example.com/a" } })).toEqual({
      url: "https://example.com/a",
    });
    expect(toOpenEntry({ ...base, open: { kind: "folder", path: "/f" } })).toEqual({
      folder: "/f",
    });
    expect(toOpenEntry({ ...base, open: { kind: "terminal", cwd: "/t" } })).toEqual({
      terminal: "/t",
    });
    expect(toOpenEntry({ ...base, open: { kind: "deskos", view: "queue" } })).toEqual({
      deskos: "queue",
    });
    // DeskOS never reopens a file: page as a URL.
    expect(
      toOpenEntry({ ...base, app: "browser", open: { kind: "url", url: "file:///etc/passwd" } }),
    ).toEqual({ app: "browser" });
    expect(
      toOpenEntry({ ...base, app: "x".repeat(200), open: { kind: "url", url: "file:///x" } }),
    ).toEqual({
      app: "x".repeat(200),
    });
  });
});

describe("captureLayout", () => {
  it("turns open windows into a draft mode, grouped by monitor and zone, back to front", () => {
    const windows: WindowInfo[] = [
      // Front to back, as adapters list them.
      win({
        id: "1",
        app: "terminal",
        monitorId: "main",
        rect: { x: 1280, y: 40, width: 1280, height: 1400 },
        open: { kind: "terminal", cwd: "/code" },
      }),
      win({
        id: "2",
        monitorId: "main",
        rect: { x: 0, y: 40, width: 1280, height: 1400 },
        open: { kind: "app", app: "editor", path: "/code" },
      }),
      win({
        id: "3",
        app: "browser",
        monitorId: "left",
        rect: left.workArea,
        open: { kind: "url", url: "http://localhost:3000" },
      }),
      win({
        id: "4",
        app: "browser",
        monitorId: "left",
        rect: left.workArea,
        open: { kind: "url", url: "http://localhost:3000" },
      }),
      win({ id: "5", monitorId: "gone", rect: main.workArea }),
    ];
    const r = captureLayout("captured", windows, [left, main], { name: "Captured" });
    expect(r).toEqual({
      captured: 4,
      skipped: 1,
      mode: {
        id: "captured",
        name: "Captured",
        layout: [
          { monitor: 1, zone: "left", open: [{ app: "editor", path: "/code" }] },
          { monitor: 1, zone: "right", open: [{ terminal: "/code" }] },
          { monitor: 2, zone: "full", open: [{ url: "http://localhost:3000" }] },
        ],
      },
    });
  });

  it("puts windows on other desktops on the monitors past the real ones", () => {
    const r = captureLayout(
      "desks",
      [
        win({ id: "a", monitorId: "main", rect: main.workArea }),
        win({ id: "b", app: "chat", monitorId: "main", desktop: 2, rect: main.workArea }),
      ],
      [main],
    );
    expect(r.mode?.layout.map((e) => [e.monitor, e.open])).toEqual([
      [1, [{ app: "editor" }]],
      [3, [{ app: "chat" }]],
    ]);
    // Resolving it again on the same desk puts each window back on its desktop.
    const back = resolveLayout(r.mode as never, [main], { virtualDesktops: true });
    expect(back.mode.placements.map((p) => p.desktop)).toEqual([0, 2]);
  });

  it("returns no mode when nothing can be captured", () => {
    expect(captureLayout("x", [], [main])).toEqual({ mode: null, captured: 0, skipped: 0 });
    expect(
      captureLayout(
        "x",
        [win({ id: "a", monitorId: "main", desktop: 20, rect: main.workArea })],
        [main],
      ),
    ).toEqual({ mode: null, captured: 0, skipped: 1 });
  });

  it("always yields a valid mode that resolves back to rects on the same monitors (property)", () => {
    const monitorsArb = fc.integer({ min: 1, max: 4 }).map((n) =>
      Array.from(
        { length: n },
        (_, i): Monitor => ({
          id: `m${i}`,
          primary: i === 0,
          bounds: { x: i * 1000, y: 0, width: 1000, height: 800 },
          workArea: { x: i * 1000, y: 0, width: 1000, height: 760 },
          scale: 1,
        }),
      ),
    );
    fc.assert(
      fc.property(
        monitorsArb.chain((monitors) =>
          fc.tuple(
            fc.constant(monitors),
            fc.array(
              fc.record({
                m: fc.integer({ min: 0, max: monitors.length - 1 }),
                x: fc.integer({ min: -200, max: 1100 }),
                y: fc.integer({ min: -200, max: 900 }),
                w: fc.integer({ min: 1, max: 1200 }),
                h: fc.integer({ min: 1, max: 1000 }),
                app: fc.constantFrom("editor", "browser", "terminal"),
              }),
              { maxLength: 30 },
            ),
          ),
        ),
        ([monitors, specs]) => {
          const windows = specs.map((s, i) => {
            const m = monitors[s.m] as Monitor;
            return win({
              id: String(i),
              app: s.app,
              monitorId: m.id,
              rect: { x: m.workArea.x + s.x, y: s.y, width: s.w, height: s.h },
            });
          });
          const r = captureLayout("p", windows, monitors);
          expect(r.captured + r.skipped).toBe(windows.length);
          if (r.mode === null) return;
          expect(modeSchema.safeParse(r.mode).success).toBe(true);
          const resolved = resolveLayout(r.mode, monitors, { virtualDesktops: true });
          for (const p of resolved.mode.placements) {
            const m = monitors.find((x) => x.id === p.monitorId) as Monitor;
            expect(p.rect.x).toBeGreaterThanOrEqual(m.workArea.x);
            expect(p.rect.x + p.rect.width).toBeLessThanOrEqual(m.workArea.x + m.workArea.width);
          }
        },
      ),
    );
  });
});
