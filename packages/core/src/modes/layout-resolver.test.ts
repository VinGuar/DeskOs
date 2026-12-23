import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Monitor, Rect } from "../os/os-adapter.ts";
import {
  mapMonitor,
  NoMonitorsError,
  orderMonitors,
  resolveLayout,
  zoneRect,
} from "./layout-resolver.ts";
import { type Mode, type ModeInput, modeSchema, toOpenTarget, ZONE_NAMES, ZONES } from "./mode.ts";

const mode = (input: ModeInput): Mode => modeSchema.parse(input);

/** The example from SPEC 4.7, which uses three monitors. */
const deepWork = mode({
  id: "deep-work",
  layout: [
    { monitor: 1, zone: "full", open: [{ app: "editor", path: "~/code/mysaas" }] },
    { monitor: 2, zone: "left", open: [{ url: "http://localhost:3000" }] },
    { monitor: 2, zone: "right", open: [{ app: "terminal", cwd: "~/code/mysaas" }] },
    { monitor: 3, zone: "full", open: [{ deskos: "dashboard" }] },
  ],
  hotkey: "Ctrl+Alt+1",
});

const screen = (id: string, x: number, primary = false, width = 1920, height = 1080): Monitor => ({
  id,
  primary,
  bounds: { x, y: 0, width, height },
  // A 40 px taskbar at the bottom.
  workArea: { x, y: 0, width, height: height - 40 },
  scale: 1,
});

const laptop = [screen("built-in", 0, true, 1440, 900)];
const two = [screen("left", 0, true), screen("right", 1920)];
const four = [
  screen("a", 0, true),
  screen("b", 1920),
  screen("c", 3840),
  screen("d", 5760, false, 2560, 1440),
];

const editor = { kind: "app", app: "editor", path: "~/code/mysaas" } as const;
const site = { kind: "url", url: "http://localhost:3000" } as const;
const shell = { kind: "terminal", cwd: "~/code/mysaas" } as const;
const board = { kind: "deskos", view: "dashboard" } as const;

describe("layout resolver: one mode on 1, 2, and 4 monitors (F2 AC2)", () => {
  it("one monitor: each layout monitor gets its own virtual desktop, full size", () => {
    expect(resolveLayout(deepWork, laptop, { virtualDesktops: true })).toEqual({
      mode: {
        id: "deep-work",
        placements: [
          {
            monitorId: "built-in",
            desktop: 0,
            rect: { x: 0, y: 0, width: 1440, height: 860 },
            open: editor,
          },
          {
            monitorId: "built-in",
            desktop: 1,
            rect: { x: 0, y: 0, width: 720, height: 860 },
            open: site,
          },
          {
            monitorId: "built-in",
            desktop: 1,
            rect: { x: 720, y: 0, width: 720, height: 860 },
            open: shell,
          },
          {
            monitorId: "built-in",
            desktop: 2,
            rect: { x: 0, y: 0, width: 1440, height: 860 },
            open: board,
          },
        ],
      },
      notes: [
        "Monitor 2 is not connected: its windows open on desktop 2 of monitor 1.",
        "Monitor 3 is not connected: its windows open on desktop 3 of monitor 1.",
      ],
    });
  });

  it("one monitor without virtual desktops: everything shares it, and a note says so", () => {
    const r = resolveLayout(deepWork, laptop, { virtualDesktops: false });
    expect(r.mode.placements.map((p) => [p.monitorId, p.desktop, p.rect.x, p.rect.width])).toEqual([
      ["built-in", undefined, 0, 1440],
      ["built-in", undefined, 0, 720],
      ["built-in", undefined, 720, 720],
      ["built-in", undefined, 0, 1440],
    ]);
    expect(r.notes).toEqual([
      "Monitor 2 is not connected and this system has no virtual desktops: its windows share monitor 1.",
      "Monitor 3 is not connected and this system has no virtual desktops: its windows share monitor 1.",
    ]);
  });

  it("two monitors: monitors 1 and 2 as written, monitor 3 on the first one's second desktop", () => {
    expect(resolveLayout(deepWork, two, { virtualDesktops: true })).toEqual({
      mode: {
        id: "deep-work",
        placements: [
          {
            monitorId: "left",
            desktop: 0,
            rect: { x: 0, y: 0, width: 1920, height: 1040 },
            open: editor,
          },
          {
            monitorId: "right",
            desktop: 0,
            rect: { x: 1920, y: 0, width: 960, height: 1040 },
            open: site,
          },
          {
            monitorId: "right",
            desktop: 0,
            rect: { x: 2880, y: 0, width: 960, height: 1040 },
            open: shell,
          },
          {
            monitorId: "left",
            desktop: 1,
            rect: { x: 0, y: 0, width: 1920, height: 1040 },
            open: board,
          },
        ],
      },
      notes: ["Monitor 3 is not connected: its windows open on desktop 2 of monitor 1."],
    });
  });

  it("four monitors: every layout monitor is a real one and no desktop is touched", () => {
    expect(resolveLayout(deepWork, four, { virtualDesktops: true })).toEqual({
      mode: {
        id: "deep-work",
        placements: [
          { monitorId: "a", rect: { x: 0, y: 0, width: 1920, height: 1040 }, open: editor },
          { monitorId: "b", rect: { x: 1920, y: 0, width: 960, height: 1040 }, open: site },
          { monitorId: "b", rect: { x: 2880, y: 0, width: 960, height: 1040 }, open: shell },
          { monitorId: "c", rect: { x: 3840, y: 0, width: 1920, height: 1040 }, open: board },
        ],
      },
      notes: [],
    });
  });
});

describe("layout resolver details", () => {
  it("counts monitors primary first, then left to right, whatever order the OS gives", () => {
    const listed = [screen("far", 3840), screen("main", 1920, true), screen("west", -1920)];
    expect(orderMonitors(listed).map((m) => m.id)).toEqual(["main", "west", "far"]);
    const stacked = [
      { ...screen("low", 0), bounds: { x: 0, y: 1080, width: 1920, height: 1080 } },
      { ...screen("high", 0), bounds: { x: 0, y: -1080, width: 1920, height: 1080 } },
      screen("p", 1920, true),
    ];
    expect(orderMonitors(stacked).map((m) => m.id)).toEqual(["p", "high", "low"]);
    expect(orderMonitors([screen("b", 0), screen("a", 0)]).map((m) => m.id)).toEqual(["a", "b"]);
  });

  it("maps layout monitors onto real ones and desktops", () => {
    expect([1, 2, 3, 4].map((n) => mapMonitor(n, 1))).toEqual([
      { index: 0, desktop: 0 },
      { index: 0, desktop: 1 },
      { index: 0, desktop: 2 },
      { index: 0, desktop: 3 },
    ]);
    expect([1, 2, 3, 4, 5].map((n) => mapMonitor(n, 2))).toEqual([
      { index: 0, desktop: 0 },
      { index: 1, desktop: 0 },
      { index: 0, desktop: 1 },
      { index: 1, desktop: 1 },
      { index: 0, desktop: 2 },
    ]);
  });

  it("puts each named zone where its name says", () => {
    const wa: Rect = { x: 100, y: 50, width: 1200, height: 900 };
    expect(zoneRect(wa, "full")).toEqual(wa);
    expect(zoneRect(wa, "left")).toEqual({ x: 100, y: 50, width: 600, height: 900 });
    expect(zoneRect(wa, "bottom-right")).toEqual({ x: 700, y: 500, width: 600, height: 450 });
    expect(zoneRect(wa, "center-third")).toEqual({ x: 500, y: 50, width: 400, height: 900 });
    expect(zoneRect(wa, "right-two-thirds")).toEqual({ x: 500, y: 50, width: 800, height: 900 });
    expect(zoneRect(wa, { x: 0.25, y: 0.5, width: 0.5, height: 0.5 })).toEqual({
      x: 400,
      y: 500,
      width: 600,
      height: 450,
    });
  });

  it("keeps the layout's order and every item of a zone", () => {
    const m = mode({
      id: "two-in-one",
      layout: [
        { monitor: 1, zone: "left", open: [{ folder: "~/a" }, { terminal: "~/a" }] },
        { monitor: 1, open: [{ kind: "deskos", view: "queue" }] },
      ],
    });
    const r = resolveLayout(m, two, { virtualDesktops: true });
    expect(r.mode.placements.map((p) => p.open.kind)).toEqual(["folder", "terminal", "deskos"]);
    expect(r.mode.placements[2]?.rect.width).toBe(1920);
    expect(r.notes).toEqual([]);
  });

  it("needs at least one monitor", () => {
    expect(() => resolveLayout(deepWork, [], { virtualDesktops: true })).toThrow(NoMonitorsError);
  });
});

describe("mode schema", () => {
  it("reads the config's short forms into what adapters open", () => {
    expect(deepWork.layout.flatMap((e) => e.open.map(toOpenTarget))).toEqual([
      editor,
      site,
      shell,
      board,
    ]);
    expect(toOpenTarget({ app: "notes" })).toEqual({ kind: "app", app: "notes" });
    expect(toOpenTarget({ app: "terminal" })).toEqual({ kind: "app", app: "terminal" });
    expect(mode({ id: "x", layout: [{ monitor: 1, open: [{ app: "a" }] }] }).layout[0]?.zone).toBe(
      "full",
    );
  });

  it("refuses bad modes", () => {
    const bad: unknown[] = [
      { id: "Bad Id", layout: [{ monitor: 1, open: [{ app: "a" }] }] },
      { id: "x", layout: [] },
      { id: "x", layout: [{ monitor: 0, open: [{ app: "a" }] }] },
      { id: "x", layout: [{ monitor: 17, open: [{ app: "a" }] }] },
      { id: "x", layout: [{ monitor: 1, open: [] }] },
      { id: "x", layout: [{ monitor: 1, zone: "middle", open: [{ app: "a" }] }] },
      {
        id: "x",
        layout: [
          { monitor: 1, zone: { x: 0.6, y: 0, width: 0.6, height: 1 }, open: [{ app: "a" }] },
        ],
      },
      { id: "x", layout: [{ monitor: 1, open: [{ url: "javascript:alert(1)" }] }] },
      { id: "x", layout: [{ monitor: 1, open: [{ url: "file:///etc/passwd" }] }] },
      { id: "x", layout: [{ monitor: 1, open: [{ kind: "url", url: "javascript:alert(1)" }] }] },
      { id: "x", layout: [{ monitor: 1, open: [{ app: "a", extra: 1 }] }] },
      { id: "x", layout: [{ monitor: 1, open: [{ app: "a" }] }], hotkey: "J" },
      { id: "x", layout: [{ monitor: 1, open: [{ app: "a" }] }], extra: true },
    ];
    for (const b of bad) expect(modeSchema.safeParse(b).success, JSON.stringify(b)).toBe(false);
  });
});

// Property tests (SPEC F2 tests): any desk from 1 to 6 monitors, any layout.
const monitorArb = fc
  .record({
    x: fc.integer({ min: -8000, max: 8000 }),
    y: fc.integer({ min: -3000, max: 3000 }),
    width: fc.integer({ min: 320, max: 7680 }),
    height: fc.integer({ min: 240, max: 4320 }),
    inset: fc.integer({ min: 0, max: 120 }),
    primary: fc.boolean(),
  })
  .map(
    (m): Omit<Monitor, "id"> => ({
      primary: m.primary,
      bounds: { x: m.x, y: m.y, width: m.width, height: m.height },
      workArea: {
        x: m.x,
        y: m.y,
        width: m.width,
        height: m.height - Math.min(m.inset, m.height - 100),
      },
      scale: 1,
    }),
  );
const deskArb = fc
  .array(monitorArb, { minLength: 1, maxLength: 6 })
  .map((ms) => ms.map((m, i): Monitor => ({ ...m, id: `m${i}` })));
const zoneArb = fc.oneof(
  fc.constantFrom(...ZONE_NAMES),
  fc
    .record({
      x: fc.double({ min: 0, max: 0.9, noNaN: true }),
      y: fc.double({ min: 0, max: 0.9, noNaN: true }),
    })
    .chain(({ x, y }) =>
      fc.record({
        x: fc.constant(x),
        y: fc.constant(y),
        width: fc.double({ min: 0.01, max: 1 - x, noNaN: true }),
        height: fc.double({ min: 0.01, max: 1 - y, noNaN: true }),
      }),
    ),
);
const openArb = fc.oneof(
  fc.record({ app: fc.constantFrom("editor", "notes", "browser") }),
  fc.record({ folder: fc.constantFrom("~/a", "C:\\work", "/srv/x") }),
  fc.record({ deskos: fc.constantFrom("dashboard", "queue") }),
  fc.record({ url: fc.constantFrom("https://example.test/a", "http://localhost:3000") }),
);
const modeArb = fc
  .array(
    fc.record({
      monitor: fc.integer({ min: 1, max: 8 }),
      zone: zoneArb,
      open: fc.array(openArb, { minLength: 1, maxLength: 3 }),
    }),
    { minLength: 1, maxLength: 12 },
  )
  .map((layout) => mode({ id: "prop", layout }));

function inside(r: Rect, wa: Rect): boolean {
  return (
    r.x >= wa.x &&
    r.y >= wa.y &&
    r.x + r.width <= wa.x + wa.width &&
    r.y + r.height <= wa.y + wa.height
  );
}

describe("layout resolver properties", () => {
  it("every placement is on a real monitor, inside its work area, whole pixels, at least 1 px", () => {
    fc.assert(
      fc.property(modeArb, deskArb, fc.boolean(), (m, desk, vd) => {
        const r = resolveLayout(m, desk, { virtualDesktops: vd });
        const byId = new Map(desk.map((d) => [d.id, d]));
        for (const p of r.mode.placements) {
          const mon = byId.get(p.monitorId);
          expect(mon).toBeDefined();
          expect(inside(p.rect, (mon as Monitor).workArea)).toBe(true);
          for (const v of [p.rect.x, p.rect.y, p.rect.width, p.rect.height]) {
            expect(Number.isInteger(v)).toBe(true);
          }
          expect(p.rect.width).toBeGreaterThanOrEqual(1);
          expect(p.rect.height).toBeGreaterThanOrEqual(1);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("one placement per item, in layout order", () => {
    fc.assert(
      fc.property(modeArb, deskArb, fc.boolean(), (m, desk, vd) => {
        const r = resolveLayout(m, desk, { virtualDesktops: vd });
        expect(r.mode.placements.map((p) => p.open)).toEqual(
          m.layout.flatMap((e) => e.open.map(toOpenTarget)),
        );
      }),
    );
  });

  it("the OS's monitor order never changes the result", () => {
    fc.assert(
      fc.property(modeArb, deskArb, fc.boolean(), fc.integer(), (m, desk, vd, seed) => {
        const shuffled = [...desk].sort(
          (a, b) => ((a.id.charCodeAt(1) * 31 + seed) % 7) - ((b.id.charCodeAt(1) * 31 + seed) % 7),
        );
        expect(resolveLayout(m, shuffled, { virtualDesktops: vd })).toEqual(
          resolveLayout(m, desk, { virtualDesktops: vd }),
        );
      }),
    );
  });

  it("desktops appear only when the layout needs more monitors than the desk has", () => {
    fc.assert(
      fc.property(modeArb, deskArb, fc.boolean(), (m, desk, vd) => {
        const r = resolveLayout(m, desk, { virtualDesktops: vd });
        const needs = Math.max(...m.layout.map((e) => e.monitor));
        const withDesktop = r.mode.placements.filter((p) => p.desktop !== undefined);
        if (needs <= desk.length || !vd) {
          expect(withDesktop).toEqual([]);
        } else {
          expect(withDesktop).toHaveLength(r.mode.placements.length);
        }
        expect(r.notes.length > 0).toBe(needs > desk.length);
      }),
    );
  });

  it("on one monitor with desktops, layout monitor n is desktop n - 1", () => {
    fc.assert(
      fc.property(modeArb, monitorArb, (m, mon) => {
        const r = resolveLayout(m, [{ ...mon, id: "only" }], { virtualDesktops: true });
        const expected = m.layout.flatMap((e) => e.open.map(() => e.monitor - 1));
        const needs = Math.max(...m.layout.map((e) => e.monitor));
        expect(r.mode.placements.map((p) => p.desktop ?? 0)).toEqual(
          needs > 1 ? expected : expected.map(() => 0),
        );
        expect(r.mode.placements.every((p) => p.monitorId === "only")).toBe(true);
      }),
    );
  });

  it("an edge that rounds to zero from below is 0, not -0", () => {
    const wa = { x: -1435, y: -1435, width: 2869, height: 2869 };
    expect(zoneRect(wa, "bottom-right")).toEqual({ x: 0, y: 0, width: 1434, height: 1434 });
  });

  it("zones that share an edge meet exactly, on any work area", () => {
    const pairs: [keyof typeof ZONES, keyof typeof ZONES][] = [
      ["left", "right"],
      ["top", "bottom"],
      ["left-third", "center-third"],
      ["center-third", "right-third"],
      ["left-third", "right-two-thirds"],
      ["left-two-thirds", "right-third"],
      ["top-left", "top-right"],
      ["top-left", "bottom-left"],
    ];
    fc.assert(
      fc.property(monitorArb, (mon) => {
        const wa = mon.workArea;
        for (const [a, b] of pairs) {
          const ra = zoneRect(wa, a);
          const rb = zoneRect(wa, b);
          const sideBySide = ZONES[a][2] === ZONES[b][0];
          if (sideBySide) expect(ra.x + ra.width).toBe(rb.x);
          else expect(ra.y + ra.height).toBe(rb.y);
        }
        const thirds = (["left-third", "center-third", "right-third"] as const).map((z) =>
          zoneRect(wa, z),
        );
        expect(thirds.reduce((sum, r) => sum + r.width, 0)).toBe(wa.width);
        expect(zoneRect(wa, "full")).toEqual(wa);
      }),
    );
  });
});
