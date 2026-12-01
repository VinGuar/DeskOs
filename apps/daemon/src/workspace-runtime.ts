import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  type Approval,
  ApprovalGate,
  type ApprovalInbox,
  type AuditActor,
  AuditLog,
  type Clock,
  ConnectorHost,
  type EventBus,
  JobRepository,
  type Keychain,
  loadIndex,
  type NoteIndex,
  NoteSchemaRegistry,
  type PackCatalog,
  PackHost,
  type PendingAction,
  type Rejection,
  registerCoreNoteTypes,
  Scheduler,
  SecretStore,
  saveIndexSnapshot,
  Vault,
} from "@deskos/core";
import { z } from "zod";

export const WORKSPACE_TYPES = [
  "employer",
  "side-project",
  "freelance",
  "personal",
  "school",
] as const;

export const workspaceConfigSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  name: z.string().min(1).max(80),
  type: z.enum(WORKSPACE_TYPES),
  /** Absolute path of the workspace folder (the vault). */
  path: z.string().min(1),
  /** Packs to enable, in order. */
  packs: z.array(z.string()).default([]),
});
export type WorkspaceConfig = z.output<typeof workspaceConfigSchema>;
export type WorkspaceConfigInput = z.input<typeof workspaceConfigSchema>;

/** The one human who decides approvals on a local install. */
export const OWNER: AuditActor = Object.freeze({ type: "user", id: "owner" });

export interface WorkspaceRuntimeOptions {
  config: WorkspaceConfigInput;
  catalog: PackCatalog;
  keychain: Keychain;
  bus: EventBus;
  clock?: Clock;
  onError?: (err: unknown) => void;
}

/**
 * One workspace's core parts, wired together and scoped to it. Holds the
 * approval inbox; only the daemon's authenticated routes reach it.
 */
export class WorkspaceRuntime {
  readonly config: Readonly<WorkspaceConfig>;
  readonly audit: AuditLog;
  readonly approvals: ApprovalGate;
  readonly scheduler: Scheduler;
  readonly secrets: SecretStore;
  readonly connectors: ConnectorHost;
  readonly packs: PackHost;
  readonly notes: NoteSchemaRegistry;
  /** The workspace folder: notes on disk, path-guarded to this folder. */
  readonly vault: Vault;
  /** Search over this workspace's notes only. */
  readonly index: NoteIndex;
  readonly jobs: JobRepository;
  readonly #inbox: ApprovalInbox;
  readonly #onError: (err: unknown) => void;
  #reevaluating: Promise<void> = Promise.resolve();

  private constructor(parts: {
    config: WorkspaceConfig;
    audit: AuditLog;
    approvals: ApprovalGate;
    inbox: ApprovalInbox;
    scheduler: Scheduler;
    secrets: SecretStore;
    connectors: ConnectorHost;
    packs: PackHost;
    notes: NoteSchemaRegistry;
    vault: Vault;
    index: NoteIndex;
    jobs: JobRepository;
    onError: (err: unknown) => void;
  }) {
    this.config = Object.freeze(parts.config);
    this.audit = parts.audit;
    this.approvals = parts.approvals;
    this.#inbox = parts.inbox;
    this.scheduler = parts.scheduler;
    this.secrets = parts.secrets;
    this.connectors = parts.connectors;
    this.packs = parts.packs;
    this.notes = parts.notes;
    this.vault = parts.vault;
    this.index = parts.index;
    this.jobs = parts.jobs;
    this.#onError = parts.onError;
  }

  get id(): string {
    return this.config.id;
  }

  static async open(opts: WorkspaceRuntimeOptions): Promise<WorkspaceRuntime> {
    const config = workspaceConfigSchema.parse(opts.config);
    const workspaceId = config.id;
    const internalDir = path.join(config.path, ".deskos");
    const onError = opts.onError ?? (() => {});
    const clock = opts.clock;
    const withClock = clock ? { clock } : {};
    await mkdir(config.path, { recursive: true });
    const audit = new AuditLog({ internalDir, workspaceId, ...withClock });
    const approvals = new ApprovalGate({
      internalDir,
      workspaceId,
      audit,
      bus: opts.bus,
      onError,
      ...withClock,
    });
    await approvals.start();
    // Claimed before any pack loads, so no feature can ever hold it.
    const inbox = approvals.claimInbox();
    const scheduler = new Scheduler({
      internalDir,
      workspaceId,
      bus: opts.bus,
      onError,
      ...withClock,
    });
    try {
      await scheduler.start();
    } catch (err) {
      // Do not leave the gate's sweep timer running for a workspace that failed to open.
      approvals.close();
      throw err;
    }
    const notes = new NoteSchemaRegistry();
    registerCoreNoteTypes(notes);
    const vault = new Vault({ root: config.path, schemas: notes, ...withClock });
    const { index } = await loadIndex(vault);
    const jobs = new JobRepository({ internalDir, workspaceId, ...withClock });
    const secrets = new SecretStore({ internalDir, workspaceId, keychain: opts.keychain });
    let runtime: WorkspaceRuntime | null = null;
    const connectors = new ConnectorHost({
      workspaceId,
      audit,
      approvals,
      secrets,
      onError,
      onChange: () => {
        if (runtime) runtime.#scheduleReevaluate();
      },
      ...withClock,
    });
    const packs = new PackHost({
      workspaceId,
      catalog: opts.catalog,
      audit,
      bus: opts.bus,
      scheduler,
      approvals,
      notes,
      connectorCapabilities: (kind) => connectors.capabilities(kind),
      onError,
      ...withClock,
    });
    runtime = new WorkspaceRuntime({
      config,
      audit,
      approvals,
      inbox,
      scheduler,
      secrets,
      connectors,
      packs,
      notes,
      vault,
      index,
      jobs,
      onError,
    });
    for (const id of config.packs) {
      try {
        await packs.enable(id);
      } catch (err) {
        onError(err);
      }
    }
    return runtime;
  }

  pending(): PendingAction[] {
    return this.#inbox.list();
  }

  approve(pendingId: string, note?: string): Promise<Approval> {
    return this.#inbox.approve(pendingId, { by: OWNER, ...(note === undefined ? {} : { note }) });
  }

  reject(pendingId: string, note?: string): Promise<Rejection> {
    return this.#inbox.reject(pendingId, { by: OWNER, ...(note === undefined ? {} : { note }) });
  }

  /** Kill switch for this workspace: blocks acts and stops scheduled work. */
  async pause(): Promise<void> {
    this.approvals.pause();
    await this.scheduler.pause();
  }

  resume(): void {
    this.approvals.resume();
    this.scheduler.resume();
  }

  get paused(): boolean {
    return this.approvals.paused;
  }

  /** Waits for any connector-driven re-check of pack features to finish. */
  settled(): Promise<void> {
    return this.#reevaluating;
  }

  async close(graceMs = 5000): Promise<void> {
    await this.#reevaluating;
    await this.packs.close();
    await this.scheduler.stop(graceMs);
    this.approvals.close();
    await saveIndexSnapshot(this.vault, this.index).catch((err: unknown) => this.#onError(err));
  }

  #scheduleReevaluate(): void {
    this.#reevaluating = this.#reevaluating
      .then(() => this.packs.reevaluate())
      .catch((err: unknown) => this.#onError(err));
  }
}
