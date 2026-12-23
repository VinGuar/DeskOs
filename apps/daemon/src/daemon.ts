import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import {
  type AgentRunner,
  type ChatModel,
  type Clock,
  EventBus,
  errorCode,
  type Keychain,
  type OsAdapter,
  type PackCatalog,
  writeFileAtomic,
} from "@deskos/core";
import { createSystemOsAdapter } from "@deskos/os-system";
import { z } from "zod";
import { type ConnectorProviders, grantOf } from "./connectors.ts";
import { DeskModes } from "./desk-modes.ts";
import { isWellFormedToken, newToken } from "./security.ts";
import { DaemonServer } from "./server.ts";
import { OWNER, WorkspaceRuntime, workspaceConfigSchema } from "./workspace-runtime.ts";

export const DEFAULT_PORT = 47821;
export const TOKEN_ACCOUNT = "daemon:token";
export const DAEMON_VERSION = "0.0.0";

export const daemonConfigSchema = z.object({
  workspaces: z.array(workspaceConfigSchema).default([]),
});
export type DaemonConfig = z.output<typeof daemonConfigSchema>;

export interface DaemonOptions {
  /** User config dir: `config.json` is read from it, `daemon.json` written to it. */
  configDir: string;
  keychain: Keychain;
  catalog: PackCatalog;
  /** Default 47821. 0 picks a free port. */
  port?: number;
  clock?: Clock;
  /** Built web UI to serve at `/`. */
  staticDir?: string;
  /** Runs agents for every workspace's jobs. Default: the Claude Code CLI on PATH. */
  agentRunner?: AgentRunner;
  /** Answers Ask questions in every workspace. Default: the Claude Code CLI on PATH, no tools. */
  chatModel?: ChatModel;
  /** Connectors a workspace may configure. Default: the ones DeskOS ships. */
  connectorProviders?: ConnectorProviders;
  /** False: connectors are read only when something asks. For tests that count requests. */
  syncConnectors?: boolean;
  /** The desk: monitors, windows, hotkeys. Default: the adapter for this OS. */
  os?: OsAdapter;
  onError?: (err: unknown) => void;
}

/** The per-install API token, created on first run and kept in the keychain. */
export async function loadOrCreateToken(keychain: Keychain): Promise<string> {
  const stored = await keychain.get(TOKEN_ACCOUNT);
  if (stored !== null && isWellFormedToken(stored)) return stored;
  const token = newToken();
  await keychain.set(TOKEN_ACCOUNT, token);
  return token;
}

export async function readDaemonConfig(configDir: string): Promise<DaemonConfig> {
  const file = path.join(configDir, "config.json");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return daemonConfigSchema.parse({});
    throw err;
  }
  const config = daemonConfigSchema.parse(JSON.parse(text));
  const ids = new Set<string>();
  for (const w of config.workspaces) {
    if (ids.has(w.id)) throw new Error(`config.json: duplicate workspace id ${w.id}`);
    ids.add(w.id);
    if (!path.isAbsolute(w.path))
      throw new Error(`config.json: workspace ${w.id} path must be absolute`);
  }
  return config;
}

/** Owns the workspace runtimes and the server. */
export class Daemon {
  readonly bus: EventBus;
  readonly token: string;
  /** Modes and their hotkeys, across workspaces (F2). */
  readonly modes: DeskModes;
  readonly #configDir: string;
  readonly #server: DaemonServer;
  readonly #runtimes: Map<string, WorkspaceRuntime>;
  /** Set when the daemon made the adapter itself, so it is the one to close it. */
  readonly #ownOs: OsAdapter | null;
  #paused = false;

  private constructor(parts: {
    configDir: string;
    bus: EventBus;
    token: string;
    runtimes: Map<string, WorkspaceRuntime>;
    port: number;
    staticDir: string | undefined;
    os: OsAdapter;
    ownOs: boolean;
    onError: (err: unknown) => void;
  }) {
    this.#configDir = parts.configDir;
    this.bus = parts.bus;
    this.token = parts.token;
    this.#runtimes = parts.runtimes;
    this.#ownOs = parts.ownOs ? parts.os : null;
    this.modes = new DeskModes({
      os: parts.os,
      bus: parts.bus,
      workspaces: () => this.#runtimes,
      onError: parts.onError,
    });
    this.#server = new DaemonServer({
      token: parts.token,
      port: parts.port,
      bus: parts.bus,
      workspaces: () => this.#runtimes,
      automation: {
        pause: () => this.pause(),
        resume: () => this.resume(),
        isPaused: () => this.#paused,
      },
      modes: this.modes,
      version: DAEMON_VERSION,
      ...(parts.staticDir === undefined ? {} : { staticDir: parts.staticDir }),
      onError: parts.onError,
    });
  }

  static async start(opts: DaemonOptions): Promise<Daemon> {
    const onError = opts.onError ?? (() => {});
    const config = await readDaemonConfig(opts.configDir);
    const token = await loadOrCreateToken(opts.keychain);
    const bus = new EventBus({
      ...(opts.clock ? { clock: opts.clock } : {}),
      onError: (err) => onError(err),
    });
    const runtimes = new Map<string, WorkspaceRuntime>();
    /** Sign-ins that end together at the service, held by anyone but `connectorId` of `self`. */
    const othersHold = (self: string) => async (grant: string, connectorId: string) => {
      for (const w of config.workspaces) {
        const runtime = runtimes.get(w.id);
        // A workspace that did not open cannot say what it holds: its configured ones count.
        const ids = runtime
          ? await runtime.signIns.holders(grant)
          : w.connectors.filter((c) => grantOf(c) === grant).map((c) => c.id);
        if (ids.some((id) => w.id !== self || id !== connectorId)) return true;
      }
      return false;
    };
    for (const w of config.workspaces) {
      try {
        runtimes.set(
          w.id,
          await WorkspaceRuntime.open({
            config: w,
            catalog: opts.catalog,
            keychain: opts.keychain,
            bus,
            onError,
            othersHold: othersHold(w.id),
            ...(opts.clock ? { clock: opts.clock } : {}),
            ...(opts.agentRunner ? { agentRunner: opts.agentRunner } : {}),
            ...(opts.chatModel ? { chatModel: opts.chatModel } : {}),
            ...(opts.syncConnectors === undefined ? {} : { syncConnectors: opts.syncConnectors }),
            ...(opts.connectorProviders ? { connectorProviders: opts.connectorProviders } : {}),
          }),
        );
      } catch (err) {
        // One broken workspace must not keep the others down.
        onError(err);
      }
    }
    const daemon = new Daemon({
      configDir: opts.configDir,
      bus,
      token,
      runtimes,
      port: opts.port ?? DEFAULT_PORT,
      staticDir: opts.staticDir,
      os: opts.os ?? createSystemOsAdapter({ onError }),
      ownOs: opts.os === undefined,
      onError,
    });
    try {
      await daemon.#server.start();
    } catch (err) {
      for (const r of runtimes.values()) await r.close(0).catch(onError);
      throw err;
    }
    // Hotkeys that cannot be bound are reported per mode, never fatal.
    await daemon.modes.sync().catch(onError);
    await writeFileAtomic(
      path.join(opts.configDir, "daemon.json"),
      `${JSON.stringify({ pid: process.pid, port: daemon.port, version: DAEMON_VERSION }, null, 2)}\n`,
    );
    return daemon;
  }

  get port(): number {
    return this.#server.port;
  }

  get address(): string | null {
    return this.#server.address;
  }

  /** Base URL. The browser link adds `#token=` (see main.ts). */
  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get paused(): boolean {
    return this.#paused;
  }

  workspace(id: string): WorkspaceRuntime | undefined {
    return this.#runtimes.get(id);
  }

  /** Kill switch (SPEC 9.9): every workspace stops acts and scheduled work. Audited per workspace. */
  async pause(): Promise<void> {
    this.#paused = true;
    for (const r of this.#runtimes.values()) {
      await r.pause();
      await r.audit.record({ actor: OWNER, action: "automation.paused", outcome: "ok" });
    }
  }

  async resume(): Promise<void> {
    this.#paused = false;
    for (const r of this.#runtimes.values()) {
      r.resume();
      await r.audit.record({ actor: OWNER, action: "automation.resumed", outcome: "ok" });
    }
  }

  async stop(graceMs = 5000): Promise<void> {
    await this.modes.close();
    await this.#ownOs?.close?.();
    await this.#server.stop();
    for (const r of this.#runtimes.values()) await r.close(graceMs);
    await rm(path.join(this.#configDir, "daemon.json"), { force: true });
  }
}
