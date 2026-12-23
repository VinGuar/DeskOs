import {
  type ActivationResult,
  activateMode,
  type CaptureResult,
  captureLayout,
  type Disposable,
  defineTopic,
  type EventBus,
  type Mode,
  ModeConflictError,
  type ModeInput,
  modeSchema,
  type OsAdapter,
  type OsCapabilities,
  type Platform,
  parseHotkey,
  UnknownModeError,
} from "@deskos/core";
import { z } from "zod";
import { OWNER, type WorkspaceRuntime } from "./workspace-runtime.ts";

/**
 * Modes on this desk (F2, M3-T06): the workspaces' modes, the global
 * hotkeys bound to them, activation, and "save current layout". One per
 * daemon, because the desk and its hotkeys are shared by every workspace.
 *
 * Opening windows on the owner's own desk is a local action the owner
 * starts (the UI or a hotkey), not a connector act, so it is audited but
 * needs no approval. Nothing else can activate a mode: Ask and agents have
 * no path here. DECISIONS.md "Modes (M3-T06)".
 */

export type ModeSource = "config" | "saved";

export type HotkeyState =
  | { readonly status: "bound" }
  | {
      readonly status: "unsupported" | "conflict" | "failed";
      readonly message: string;
    };

export interface ModeView {
  readonly mode: Mode;
  readonly source: ModeSource;
  /** Null when the mode has no hotkey. */
  readonly hotkey: HotkeyState | null;
}

export type CaptureView =
  | ({ readonly status: "ok" } & CaptureResult)
  | { readonly status: "unsupported" | "failed" | "empty"; readonly message: string };

export const modeActivatedTopic = defineTopic(
  "mode.activated",
  z.object({
    mode_id: z.string(),
    trigger: z.enum(["ui", "hotkey"]),
    status: z.enum(["opened", "partial", "unsupported", "failed"]),
    message: z.string(),
  }),
);

export class ConfigModeError extends Error {
  constructor(id: string) {
    super(`${id} comes from config.json: edit it there`);
    this.name = "ConfigModeError";
  }
}

interface Binding {
  readonly key: string;
  readonly disposable: Disposable;
}

export interface DeskModesOptions {
  os: OsAdapter;
  bus: EventBus;
  workspaces: () => ReadonlyMap<string, WorkspaceRuntime>;
  onError?: (err: unknown) => void;
}

function keyOf(workspaceId: string, modeId: string): string {
  return `${workspaceId}/${modeId}`;
}

function comboOf(mode: Mode): string | null {
  return mode.hotkey === undefined ? null : parseHotkey(mode.hotkey).combo;
}

export class DeskModes {
  readonly #os: OsAdapter;
  readonly #bus: EventBus;
  readonly #workspaces: () => ReadonlyMap<string, WorkspaceRuntime>;
  readonly #onError: (err: unknown) => void;
  /** By normalized combo. */
  readonly #bindings = new Map<string, Binding>();
  /** By workspace/mode key. */
  #states = new Map<string, HotkeyState>();
  #chain: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(opts: DeskModesOptions) {
    this.#os = opts.os;
    this.#bus = opts.bus;
    this.#workspaces = opts.workspaces;
    this.#onError = opts.onError ?? (() => {});
  }

  desk(): { platform: Platform; capabilities: OsCapabilities } {
    return { platform: this.#os.platform, capabilities: this.#os.capabilities() };
  }

  /** Config modes first, then saved ones, each in order. */
  async list(w: WorkspaceRuntime): Promise<ModeView[]> {
    const saved = await w.modes.list();
    const view = (mode: Mode, source: ModeSource): ModeView => ({
      mode,
      source,
      hotkey: mode.hotkey === undefined ? null : (this.#states.get(keyOf(w.id, mode.id)) ?? null),
    });
    return [...w.config.modes.map((m) => view(m, "config")), ...saved.map((m) => view(m, "saved"))];
  }

  async find(w: WorkspaceRuntime, id: string): Promise<{ mode: Mode; source: ModeSource } | null> {
    const fromConfig = w.config.modes.find((m) => m.id === id);
    if (fromConfig) return { mode: fromConfig, source: "config" };
    const saved = await w.modes.get(id);
    return saved ? { mode: saved, source: "saved" } : null;
  }

  /** Saves a mode made or edited in the UI, then rebinds hotkeys. */
  async save(w: WorkspaceRuntime, input: ModeInput, replaces?: string): Promise<Mode> {
    const mode = modeSchema.parse(input);
    if (replaces !== undefined && w.config.modes.some((m) => m.id === replaces)) {
      throw new ConfigModeError(replaces);
    }
    const clash = w.config.modes.find((m) => m.id === mode.id);
    if (clash) throw new ModeConflictError("mode_exists", `a mode named ${mode.id} already exists`);
    const combo = comboOf(mode);
    const holder = combo === null ? undefined : w.config.modes.find((m) => comboOf(m) === combo);
    if (holder) throw new ModeConflictError("hotkey_taken", `${combo} already opens ${holder.id}`);
    const saved = await w.modes.save(mode, replaces === undefined ? {} : { replaces });
    await w.audit.record({
      actor: OWNER,
      action: replaces === undefined ? "mode.created" : "mode.updated",
      outcome: "ok",
      target: saved.id,
      ...(replaces !== undefined && replaces !== saved.id
        ? { data: { renamed_from: replaces } }
        : {}),
    });
    await this.sync();
    return saved;
  }

  async remove(w: WorkspaceRuntime, id: string): Promise<boolean> {
    if (w.config.modes.some((m) => m.id === id)) throw new ConfigModeError(id);
    const removed = await w.modes.remove(id);
    if (!removed) return false;
    await w.audit.record({ actor: OWNER, action: "mode.deleted", outcome: "ok", target: id });
    await this.sync();
    return true;
  }

  async reorder(w: WorkspaceRuntime, ids: readonly string[]): Promise<Mode[]> {
    const modes = await w.modes.reorder(ids);
    await w.audit.record({ actor: OWNER, action: "mode.reordered", outcome: "ok" });
    return modes;
  }

  /** Null when the workspace has no such mode. Never throws for what the OS cannot do. */
  async activate(
    w: WorkspaceRuntime,
    id: string,
    trigger: "ui" | "hotkey",
  ): Promise<ActivationResult | null> {
    const found = await this.find(w, id);
    if (!found) return null;
    const result = await activateMode(this.#os, found.mode);
    await w.audit.record({
      actor: OWNER,
      action: "mode.activated",
      outcome: result.status === "opened" ? "ok" : result.status === "partial" ? "info" : "error",
      target: id,
      data: {
        trigger,
        status: result.status,
        opened: result.items.filter((i) => i.status === "opened").length,
        placements: result.items.length,
      },
    });
    await this.#bus.publish(w.id, modeActivatedTopic, {
      mode_id: id,
      trigger,
      status: result.status,
      message: result.message,
    });
    return result;
  }

  /** A draft mode from the open windows. Nothing is saved. */
  async capture(id: string, name?: string): Promise<CaptureView> {
    const caps = this.#os.capabilities();
    if (!caps.windowList || !caps.monitors) {
      return {
        status: "unsupported",
        message: "Reading open windows is not supported on this OS.",
      };
    }
    try {
      const windows = await this.#os.listWindows();
      if (!windows.ok) return { status: windows.reason, message: windows.message };
      const monitors = await this.#os.listMonitors();
      if (!monitors.ok) return { status: monitors.reason, message: monitors.message };
      const result = captureLayout(id, windows.value, monitors.value, name ? { name } : {});
      if (result.mode === null) {
        return { status: "empty", message: "No open window could be captured." };
      }
      return { status: "ok", ...result };
    } catch (err) {
      return { status: "failed", message: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Binds every mode hotkey of every workspace, in workspace then mode
   * order; the first claim on a combo wins and later ones are conflicts.
   * Keeps bindings that did not change.
   */
  sync(): Promise<void> {
    const run = this.#chain.then(() => this.#sync());
    this.#chain = run.catch(() => {});
    return run;
  }

  /** Releases every hotkey. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#chain;
    for (const b of this.#bindings.values()) b.disposable.dispose();
    this.#bindings.clear();
    this.#states = new Map();
  }

  async #sync(): Promise<void> {
    if (this.#closed) return;
    const wanted = new Map<string, { key: string; workspace: WorkspaceRuntime; modeId: string }>();
    const states = new Map<string, HotkeyState>();
    const owners = new Map<string, string>();
    for (const w of this.#workspaces().values()) {
      let modes: ModeView[];
      try {
        modes = await this.list(w);
      } catch (err) {
        // A broken modes.json in one workspace must not unbind the others.
        this.#onError(err);
        continue;
      }
      for (const { mode } of modes) {
        const combo = comboOf(mode);
        if (combo === null) continue;
        const key = keyOf(w.id, mode.id);
        const owner = owners.get(combo);
        if (owner !== undefined) {
          states.set(key, { status: "conflict", message: `${combo} already opens ${owner}` });
          continue;
        }
        owners.set(combo, `${mode.name ?? mode.id} in ${w.config.name}`);
        wanted.set(combo, { key, workspace: w, modeId: mode.id });
      }
    }
    for (const [combo, b] of this.#bindings) {
      if (wanted.get(combo)?.key !== b.key) {
        b.disposable.dispose();
        this.#bindings.delete(combo);
      }
    }
    const canBind = this.#os.capabilities().hotkeys;
    for (const [combo, want] of wanted) {
      if (this.#bindings.has(combo)) {
        states.set(want.key, { status: "bound" });
        continue;
      }
      if (!canBind) {
        states.set(want.key, {
          status: "unsupported",
          message: "Global hotkeys are not supported on this OS.",
        });
        continue;
      }
      const { workspace, modeId } = want;
      const r = await this.#os.registerHotkey(combo, () => {
        // Looked up again on press: the workspace may have closed.
        const w = this.#workspaces().get(workspace.id);
        if (w) this.activate(w, modeId, "hotkey").catch((err: unknown) => this.#onError(err));
      });
      if (r.ok) {
        this.#bindings.set(combo, { key: want.key, disposable: r.value });
        states.set(want.key, { status: "bound" });
      } else {
        states.set(want.key, {
          status: r.reason === "unsupported" ? "unsupported" : "failed",
          message: r.message,
        });
      }
    }
    this.#states = states;
  }
}

export { ModeConflictError, UnknownModeError };
