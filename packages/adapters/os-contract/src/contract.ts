import {
  type Monitor,
  monitorSchema,
  type OsAdapter,
  type OsResult,
  type PlacementReport,
  type ResolvedMode,
  windowInfoSchema,
} from "@deskos/core";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The OsAdapter contract (SPEC 4.4, F2 AC3, M3-T05). Every adapter's tests
 * call this with a factory, so all adapters answer the same suite. It checks
 * only what is safe on any machine: it opens no window, moves nothing, and
 * shows no notification. What needs a real desk is in TESTING.md's manual
 * checklist.
 */
export interface ContractOptions {
  /** Called after each test with the adapter it made. */
  cleanup?: (adapter: OsAdapter) => void | Promise<void>;
  /**
   * A combo safe to bind for a moment on this machine. Default
   * `Ctrl+Alt+Shift+F24`, which no keyboard has.
   */
  hotkey?: string;
  /** Per test, in ms, for adapters that start a helper process. Default: the runner's. */
  timeout?: number;
}

const PLATFORMS = ["mac", "windows", "linux", "fake"];
const CAPABILITIES = [
  "hotkeys",
  "windowLayout",
  "virtualDesktops",
  "monitors",
  "notifications",
  "focusWindow",
  "windowList",
] as const;

/** A function that must answer, never throw, even for input it rejects. */
async function answers<T>(fn: () => T | Promise<T>): Promise<T> {
  let threw: unknown = null;
  let value: T | undefined;
  try {
    value = await fn();
  } catch (err) {
    threw = err;
  }
  expect(threw, "the adapter threw instead of returning a result").toBeNull();
  return value as T;
}

function expectResult(r: OsResult<unknown>): void {
  expect(typeof r.ok).toBe("boolean");
  if (!r.ok) {
    expect(["unsupported", "failed"]).toContain(r.reason);
    expect(typeof r.message).toBe("string");
    expect(r.message.length).toBeGreaterThan(0);
  }
}

function expectUnsupported(r: OsResult<unknown>): void {
  expect(r).toMatchObject({ ok: false, reason: "unsupported" });
}

/** A placement no desk has, so nothing opens even on a real adapter. */
function ghostMode(placements: ResolvedMode["placements"]): ResolvedMode {
  return { id: "contract", placements };
}

const ghost = (extra: Partial<ResolvedMode["placements"][number]> = {}) => ({
  monitorId: "deskos-contract-no-such-monitor",
  rect: { x: 0, y: 0, width: 100, height: 100 },
  open: { kind: "deskos" as const, view: "dashboard" },
  ...extra,
});

export function osAdapterContract(
  name: string,
  make: () => OsAdapter | Promise<OsAdapter>,
  opts: ContractOptions = {},
): void {
  const combo = opts.hotkey ?? "Ctrl+Alt+Shift+F24";
  describe(`OsAdapter contract: ${name}`, () => {
    const made: OsAdapter[] = [];
    const adapter = async () => {
      const a = await make();
      made.push(a);
      return a;
    };
    afterEach(async () => {
      for (const a of made.splice(0)) await opts.cleanup?.(a);
    }, opts.timeout);

    it(
      "says what it is and what it can do",
      async () => {
        const os = await adapter();
        expect(PLATFORMS).toContain(os.platform);
        const caps = os.capabilities();
        expect(Object.keys(caps).sort()).toEqual([...CAPABILITIES].sort());
        for (const c of CAPABILITIES) expect(typeof caps[c]).toBe("boolean");
        // Desktops are only reachable through window placement.
        if (caps.virtualDesktops) expect(caps.windowLayout).toBe(true);
        expect(os.configDir().length).toBeGreaterThan(0);
      },
      opts.timeout,
    );

    it(
      "answers unsupported for every capability it lacks, never throwing (F2 AC3)",
      async () => {
        const os = await adapter();
        const caps = os.capabilities();
        if (!caps.hotkeys)
          expectUnsupported(await answers(() => os.registerHotkey(combo, () => {})));
        if (!caps.windowLayout) {
          // Either the whole call, or each placement (an adapter may open apps it cannot place).
          const r = await answers(() => os.openMode(ghostMode([ghost()])));
          if (r.ok) for (const p of r.value) expect(p.result.ok).toBe(false);
          else expectUnsupported(r);
        }
        if (!caps.focusWindow) expectUnsupported(await answers(() => os.focusWindow({ id: "x" })));
        if (!caps.monitors) expectUnsupported(await answers(() => os.listMonitors()));
        if (!caps.notifications) expectUnsupported(await answers(() => os.notify({ title: "x" })));
        if (!caps.windowList) expectUnsupported(await answers(() => os.listWindows()));
      },
      opts.timeout,
    );

    it(
      "rejects bad input with a result, never an exception",
      async () => {
        const os = await adapter();
        for (const bad of ["", "J", "Ctrl+", "Ctrl+Alt+Nope", "Ctrl+A+B"]) {
          const r = await answers(() => os.registerHotkey(bad, () => {}));
          expectResult(r);
          expect(r.ok, bad).toBe(false);
        }
        const notMode = { id: "", placements: [{ nonsense: true }] } as unknown as ResolvedMode;
        const r = await answers(() => os.openMode(notMode));
        expect(r.ok).toBe(false);
        expectResult(r);
        const n = await answers(() => os.notify({ title: "" }));
        expect(n.ok).toBe(false);
        expectResult(n);
        expectResult(await answers(() => os.focusWindow({ id: "deskos-contract-no-such-window" })));
      },
      opts.timeout,
    );

    it(
      "lists valid monitors, at most one of them primary",
      async () => {
        const os = await adapter();
        if (!os.capabilities().monitors) return;
        const r = await answers(() => os.listMonitors());
        expectResult(r);
        if (!r.ok) return;
        const monitors: Monitor[] = r.value;
        expect(monitors.length).toBeGreaterThan(0);
        for (const m of monitors) {
          expect(monitorSchema.safeParse(m).success, JSON.stringify(m)).toBe(true);
          expect(m.workArea.width).toBeLessThanOrEqual(m.bounds.width);
          expect(m.workArea.height).toBeLessThanOrEqual(m.bounds.height);
        }
        expect(monitors.filter((m) => m.primary).length).toBeLessThanOrEqual(1);
        expect(new Set(monitors.map((m) => m.id)).size).toBe(monitors.length);
      },
      opts.timeout,
    );

    it(
      "lists valid windows, each on a listed monitor",
      async () => {
        const os = await adapter();
        const caps = os.capabilities();
        if (!caps.windowList) return;
        const r = await answers(() => os.listWindows());
        expectResult(r);
        if (!r.ok) return;
        for (const w of r.value) {
          expect(windowInfoSchema.safeParse(w).success, JSON.stringify(w)).toBe(true);
        }
        if (!caps.monitors || r.value.length === 0) return;
        const monitors = await os.listMonitors();
        if (!monitors.ok) return;
        const ids = new Set(monitors.value.map((m) => m.id));
        for (const w of r.value) expect(ids.has(w.monitorId), w.monitorId).toBe(true);
      },
      opts.timeout,
    );

    it(
      "opens nothing for an empty mode, and reports each placement in order",
      async () => {
        const os = await adapter();
        if (!os.capabilities().windowLayout) return;
        const empty = await answers(() => os.openMode(ghostMode([])));
        expect(empty).toEqual({ ok: true, value: [] });
        const r = await answers(() =>
          os.openMode(ghostMode([ghost(), ghost({ open: { kind: "folder", path: "x" } })])),
        );
        expectResult(r);
        if (!r.ok) return;
        const reports: PlacementReport[] = r.value;
        expect(reports.map((p) => p.index)).toEqual([0, 1]);
        // No such monitor: each placement fails on its own; nothing opened.
        for (const p of reports) {
          expectResult(p.result);
          expect(p.result.ok).toBe(false);
        }
      },
      opts.timeout,
    );

    it(
      "refuses a desktop placement when it has no virtual desktops",
      async () => {
        const os = await adapter();
        const caps = os.capabilities();
        if (!caps.windowLayout || caps.virtualDesktops || !caps.monitors) return;
        const listed = await os.listMonitors();
        if (!listed.ok || listed.value.length === 0) return;
        // A real monitor, so the only thing wrong is the desktop.
        const monitorId = (listed.value[0] as Monitor).id;
        const r = await answers(() => os.openMode(ghostMode([ghost({ monitorId, desktop: 1 })])));
        expect(r.ok).toBe(true);
        if (r.ok) expectUnsupported((r.value[0] as PlacementReport).result);
      },
      opts.timeout,
    );

    it(
      "binds a hotkey once, refuses a second binding without throwing, and unbinds idempotently",
      async () => {
        const os = await adapter();
        if (!os.capabilities().hotkeys) return;
        const first = await answers(() => os.registerHotkey(combo, () => {}));
        expectResult(first);
        if (!first.ok) return;
        const second = await answers(() => os.registerHotkey(combo, () => {}));
        expect(second.ok).toBe(false);
        expectResult(second);
        first.value.dispose();
        first.value.dispose();
        const again = await answers(() => os.registerHotkey(combo, () => {}));
        expect(again.ok).toBe(true);
        if (again.ok) again.value.dispose();
      },
      opts.timeout,
    );

    it(
      "lets monitor listeners go, more than once",
      async () => {
        const os = await adapter();
        const sub = await answers(() => os.onMonitorsChanged(() => {}));
        sub.dispose();
        sub.dispose();
      },
      opts.timeout,
    );
  });
}
