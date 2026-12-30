import { z } from "zod";
import {
  type ActionSpecInput,
  type Approval,
  ApprovalDeniedError,
  type ApprovalGate,
  type Decision,
  NotPendingError,
  type PendingAction,
  type Rejection,
  type SubmitInput,
} from "../approvals/approval-gate.ts";
import type { AuditActor, AuditEntry, AuditInput, AuditLog } from "../audit/audit-log.ts";
import type { Capability } from "../capabilities.ts";
import { type Clock, systemClock } from "../clock.ts";
import type { ConnectedItems } from "../connectors/connected-items.ts";
import type { SyncedItemsListener } from "../connectors/synced-items.ts";
import {
  type BusEvent,
  type BusHandler,
  defineTopic,
  type EventBus,
  type Subscription,
  type Topic,
  type WorkspaceBus,
} from "../events/bus.ts";
import type {
  ScheduledTask,
  Scheduler,
  TaskHandler,
  UpsertTaskInput,
} from "../scheduler/scheduler.ts";
import type { TerminalView } from "../terminal/history.ts";
import { KeyedLock } from "../util/keyed-lock.ts";
import type { NoteSchema, NoteSchemaRegistry } from "../vault/schema.ts";
import { type Contribution, type ExtensionPoint, ExtensionRegistry } from "./extension-points.ts";
import {
  DEFAULT_VOCABULARY,
  type FeatureModule,
  type Pack,
  type PackCatalog,
  type VocabularyKey,
} from "./pack.ts";

export const DEFAULT_REGISTER_TIMEOUT_MS = 10_000;

/** Local ids a feature picks for its scheduled tasks and contributions. */
const LOCAL_ID = /^[a-z0-9][a-z0-9-]{0,45}$/;

export type FeatureState = "active" | "unavailable" | "failed";

export interface FeatureStatus {
  readonly id: string;
  readonly state: FeatureState;
  /** Why it is unavailable or failed. */
  readonly reason?: string;
}

export interface PackStatus {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly features: readonly FeatureStatus[];
}

const featureStatusSchema = z.object({
  id: z.string(),
  state: z.enum(["active", "unavailable", "failed"]),
  reason: z.string().optional(),
});

export const packEnabledTopic = defineTopic(
  "pack.enabled",
  z.object({ pack_id: z.string(), version: z.string(), features: z.array(featureStatusSchema) }),
);
export const packDisabledTopic = defineTopic("pack.disabled", z.object({ pack_id: z.string() }));
export const packFeaturesChangedTopic = defineTopic(
  "pack.features.changed",
  z.object({ pack_id: z.string(), features: z.array(featureStatusSchema) }),
);

/** The bus as a feature sees it: its own workspace only, publishing only under `<pack>.`. */
export interface PackBus {
  publish<S extends z.ZodType>(
    topic: Topic<S>,
    payload: z.input<S>,
  ): Promise<BusEvent<z.output<S>>>;
  subscribe<S extends z.ZodType>(topic: Topic<S>, handler: BusHandler<z.output<S>>): Subscription;
  subscribe(pattern: string, handler: BusHandler): Subscription;
}

/** The scheduler as a feature sees it: kinds become `<pack>.<kind>`, ids `<pack>_<feature>_<id>`. */
export interface PackScheduler {
  register<S extends z.ZodType>(handler: TaskHandler<S>): void;
  /** Same id and definition on every boot is a no-op. `id` is the feature-local id. */
  upsert(input: Omit<UpsertTaskInput, "source"> & { id: string }): Promise<ScheduledTask>;
  remove(id: string): Promise<boolean>;
  /** This feature's tasks. */
  list(): ScheduledTask[];
}

/** The ApprovalGate as a feature sees it: only its own requests, no deciding, no kill switch. */
export interface PackApprovals {
  submit(input: Omit<SubmitInput, "requested_by" | "source">): Promise<PendingAction>;
  request(input: Omit<SubmitInput, "requested_by" | "source">): Promise<Decision>;
  awaitDecision(id: string): Promise<Decision>;
  cancel(id: string): Promise<Rejection>;
  execute<T>(approval: Approval, action: ActionSpecInput, fn: () => Promise<T>): Promise<T>;
  /** This feature's pending requests. */
  list(): PendingAction[];
}

/** Everything a feature gets. All of it is undone when the feature unloads. */
export interface FeatureContext {
  readonly workspaceId: string;
  readonly packId: string;
  readonly featureId: string;
  /**
   * The workspace folder, to look at. Changes go through the vault, a
   * sandbox, or an approval. Null: the host was given none.
   */
  readonly folder: string | null;
  /** What the workspace's connectors brought in, to look at. Null: the host was given none. */
  readonly items: ConnectedItems | null;
  /** Commands the owner ran in the workspace folder, to look at. Null: not recorded here. */
  readonly terminal: TerminalView | null;
  /** `{ type: "feature", id: "<pack>/<feature>" }`. */
  readonly actor: AuditActor;
  /** Aborts when the feature unloads. */
  readonly signal: AbortSignal;
  readonly bus: PackBus | null;
  readonly scheduler: PackScheduler | null;
  readonly approvals: PackApprovals | null;
  /** Writes an audit entry as this feature. `action` must start with `<pack>.`. */
  audit(input: Omit<AuditInput, "actor">): Promise<AuditEntry>;
  registerNoteType(type: string, schema: NoteSchema): void;
  /** Contribution id becomes `<pack>.<localId>`. */
  contribute<S extends z.ZodType>(
    point: ExtensionPoint<S>,
    localId: string,
    value: z.input<S>,
  ): void;
  /** Runs on unload, after everything registered later has been undone. */
  onDispose(fn: () => unknown): void;
  /** Entity label with this workspace's pack vocabulary applied. */
  label(key: VocabularyKey, opts?: { plural?: boolean }): string;
  /** What the workspace's connectors of this kind can do right now. */
  connectorCapabilities(kind: string): readonly Capability[];
}

export interface PackHostOptions {
  workspaceId: string;
  /** The workspace folder, absolute. */
  folder?: string;
  /** Must belong to the same workspace. */
  items?: ConnectedItems;
  /** Must belong to the same workspace. Absent: the owner did not turn recording on. */
  terminal?: TerminalView;
  catalog: PackCatalog;
  /** Must belong to the same workspace. */
  audit: AuditLog;
  bus?: EventBus;
  scheduler?: Scheduler;
  approvals?: ApprovalGate;
  notes?: NoteSchemaRegistry;
  /** What connectors of a kind can do in this workspace. Default: nothing (no connectors). */
  connectorCapabilities?: (kind: string) => readonly Capability[];
  clock?: Clock;
  registerTimeoutMs?: number;
  /** Errors with no caller to throw to: failed features, failed cleanups. */
  onError?: (err: unknown) => void;
}

const SYSTEM: AuditActor = Object.freeze({ type: "system", id: "pack-host" });

class FeatureUnit {
  readonly controller = new AbortController();
  readonly #disposers: (() => unknown)[] = [];
  readonly name: string;
  #disposed = false;

  constructor(name: string) {
    this.name = name;
  }

  guard(): void {
    if (this.#disposed) throw new Error(`feature ${this.name} is unloaded`);
  }

  track(fn: () => unknown): void {
    this.guard();
    this.#disposers.push(fn);
  }

  async dispose(report: (err: unknown) => void): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.controller.abort(new Error(`feature ${this.name} unloaded`));
    for (const fn of this.#disposers.splice(0).reverse()) {
      try {
        await fn();
      } catch (err) {
        report(err);
      }
    }
  }
}

interface LoadedFeature {
  module: Readonly<FeatureModule>;
  state: FeatureState;
  reason?: string;
  unit?: FeatureUnit;
}

interface EnabledPack {
  pack: Pack;
  features: LoadedFeature[];
}

/**
 * Enables catalog packs in one workspace and loads their features. Design:
 * DECISIONS.md "Pack host (M1-T05)".
 */
export class PackHost {
  readonly workspaceId: string;
  readonly #folder: string | null;
  readonly #items: ConnectedItems | null;
  readonly #terminal: TerminalView | null;
  readonly #catalog: PackCatalog;
  readonly #audit: AuditLog;
  readonly #bus: WorkspaceBus | null;
  readonly #scheduler: Scheduler | null;
  readonly #approvals: ApprovalGate | null;
  readonly #notes: NoteSchemaRegistry | null;
  readonly #capabilities: (kind: string) => readonly Capability[];
  readonly #clock: Clock;
  readonly #registerTimeoutMs: number;
  readonly #onError: (err: unknown) => void;
  readonly #extensions = new ExtensionRegistry();
  readonly #lock = new KeyedLock();
  readonly #enabled = new Map<string, EnabledPack>();
  #closed = false;

  constructor(opts: PackHostOptions) {
    if (opts.workspaceId.length === 0) throw new Error("workspaceId is required");
    if (opts.audit.workspaceId !== opts.workspaceId) {
      throw new Error("audit log belongs to another workspace");
    }
    for (const [name, part] of [
      ["scheduler", opts.scheduler],
      ["approval gate", opts.approvals],
      ["connected items", opts.items],
      ["terminal history", opts.terminal],
    ] as const) {
      if (part && part.workspaceId !== opts.workspaceId) {
        throw new Error(`${name} belongs to another workspace`);
      }
    }
    this.workspaceId = opts.workspaceId;
    this.#folder = opts.folder ?? null;
    this.#items = opts.items ?? null;
    this.#terminal = opts.terminal ?? null;
    this.#catalog = opts.catalog;
    this.#audit = opts.audit;
    this.#bus = opts.bus ? opts.bus.forWorkspace(opts.workspaceId) : null;
    this.#scheduler = opts.scheduler ?? null;
    this.#approvals = opts.approvals ?? null;
    this.#notes = opts.notes ?? null;
    this.#capabilities = opts.connectorCapabilities ?? (() => []);
    this.#clock = opts.clock ?? systemClock;
    this.#registerTimeoutMs = opts.registerTimeoutMs ?? DEFAULT_REGISTER_TIMEOUT_MS;
    if (!(Number.isInteger(this.#registerTimeoutMs) && this.#registerTimeoutMs > 0)) {
      throw new Error("registerTimeoutMs must be a positive integer");
    }
    this.#onError = opts.onError ?? (() => {});
  }

  /** Enables a catalog pack and loads its features. Enabling an enabled pack is a no-op. */
  enable(packId: string, opts: { by?: AuditActor } = {}): Promise<PackStatus> {
    return this.#serial(async () => {
      this.#requireOpen();
      const current = this.#enabled.get(packId);
      if (current) return statusOf(current);
      const pack = this.#catalog.get(packId);
      if (!pack) throw new Error(`pack ${packId} is not in the catalog`);
      const entry: EnabledPack = {
        pack,
        features: pack.features.map((module) => ({ module, state: "unavailable" })),
      };
      this.#enabled.set(packId, entry);
      for (const feature of entry.features) await this.#load(pack, feature);
      const status = statusOf(entry);
      try {
        await this.#audit.record({
          actor: opts.by ?? SYSTEM,
          action: "pack.enabled",
          outcome: "ok",
          target: packId,
          data: { version: pack.manifest.version, features: status.features },
        });
      } catch (err) {
        // A config change that cannot be audited does not happen.
        await this.#unloadPack(entry);
        this.#enabled.delete(packId);
        throw err;
      }
      this.#emit(packEnabledTopic, {
        pack_id: packId,
        version: pack.manifest.version,
        features: [...status.features],
      });
      return status;
    });
  }

  /**
   * Unloads the pack, cancels its pending approval requests, and leaves its
   * scheduled tasks dormant (or removes them with purgeSchedules). Returns
   * false if it was not enabled.
   */
  disable(
    packId: string,
    opts: { by?: AuditActor; purgeSchedules?: boolean } = {},
  ): Promise<boolean> {
    return this.#serial(async () => {
      this.#requireOpen();
      const entry = this.#enabled.get(packId);
      if (!entry) return false;
      await this.#unloadPack(entry);
      this.#enabled.delete(packId);
      const by = opts.by ?? SYSTEM;
      const cancelled = await this.#cancelRequests(packId, by);
      const purged = opts.purgeSchedules ? await this.#purgeSchedules(packId) : 0;
      await this.#audit.record({
        actor: by,
        action: "pack.disabled",
        outcome: "ok",
        target: packId,
        data: { cancelled_requests: cancelled, purged_schedules: purged },
      });
      this.#emit(packDisabledTopic, { pack_id: packId });
      return true;
    });
  }

  /**
   * Re-checks connector needs after connectors change: loads features whose
   * needs are now met, unloads those whose needs no longer are. Failed
   * features stay failed until the pack is disabled and enabled again.
   */
  reevaluate(): Promise<void> {
    return this.#serial(async () => {
      this.#requireOpen();
      for (const entry of this.#enabled.values()) {
        let changed = false;
        for (const feature of entry.features) {
          const unmet = this.#unmet(feature.module);
          if (feature.state === "active" && unmet) {
            await feature.unit?.dispose((e) => this.#report(e));
            setState(feature, "unavailable", unmet);
            changed = true;
          } else if (feature.state === "unavailable") {
            const before = feature.reason;
            await this.#load(entry.pack, feature);
            changed ||= feature.state !== "unavailable" || feature.reason !== before;
          }
        }
        if (changed) {
          this.#emit(packFeaturesChangedTopic, {
            pack_id: entry.pack.manifest.id,
            features: [...statusOf(entry).features],
          });
        }
      }
    });
  }

  /** Shutdown: unloads everything, newest pack first. Pending requests and schedules carry over. */
  close(): Promise<void> {
    return this.#serial(async () => {
      if (this.#closed) return;
      this.#closed = true;
      for (const entry of [...this.#enabled.values()].reverse()) await this.#unloadPack(entry);
      this.#enabled.clear();
    });
  }

  /** Enabled pack ids, in enable order. */
  enabled(): string[] {
    return [...this.#enabled.keys()];
  }

  status(): PackStatus[] {
    return [...this.#enabled.values()].map(statusOf);
  }

  contributions<S extends z.ZodType>(point: ExtensionPoint<S>): Contribution<z.output<S>>[] {
    return this.#extensions.list(point);
  }

  contribution<S extends z.ZodType>(
    point: ExtensionPoint<S>,
    id: string,
  ): Contribution<z.output<S>> | undefined {
    return this.#extensions.get(point, id);
  }

  /** The first enabled pack that labels the entity wins; otherwise the core default. */
  label(key: VocabularyKey, opts: { plural?: boolean } = {}): string {
    let label = DEFAULT_VOCABULARY[key];
    for (const entry of this.#enabled.values()) {
      const own = entry.pack.manifest.vocabulary[key];
      if (own) {
        label = own;
        break;
      }
    }
    return opts.plural ? label.plural : label.singular;
  }

  async #load(pack: Pack, feature: LoadedFeature): Promise<void> {
    const unmet = this.#unmet(feature.module);
    if (unmet) {
      setState(feature, "unavailable", unmet);
      return;
    }
    const name = `${pack.manifest.id}/${feature.module.id}`;
    const unit = new FeatureUnit(name);
    const ctx = this.#context(pack, feature.module, unit);
    let timer: { cancel(): void } | null = null;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = this.#clock.setTimeout(
          () =>
            reject(
              new Error(
                `feature ${name} did not finish registering in ${this.#registerTimeoutMs} ms`,
              ),
            ),
          this.#registerTimeoutMs,
        );
      });
      await Promise.race([Promise.resolve().then(() => feature.module.register(ctx)), timeout]);
      feature.unit = unit;
      setState(feature, "active");
    } catch (err) {
      await unit.dispose((e) => this.#report(e));
      delete feature.unit;
      setState(feature, "failed", errorMessage(err));
      this.#report(err);
      await this.#audit
        .record({
          actor: SYSTEM,
          action: "pack.feature.failed",
          outcome: "error",
          target: name,
          data: { error: errorMessage(err) },
        })
        .catch((e: unknown) => this.#report(e));
    } finally {
      (timer as { cancel(): void } | null)?.cancel();
    }
  }

  async #unloadPack(entry: EnabledPack): Promise<void> {
    for (const feature of [...entry.features].reverse()) {
      if (feature.unit) {
        await feature.unit.dispose((e) => this.#report(e));
        delete feature.unit;
      }
    }
  }

  #unmet(module: Readonly<FeatureModule>): string | undefined {
    const missing = (module.needs ?? []).filter(
      (n) => !this.#capabilities(n.connector).includes(n.capability),
    );
    if (missing.length === 0) return undefined;
    return `needs ${missing.map((n) => `${n.connector}:${n.capability}`).join(", ")}`;
  }

  async #cancelRequests(packId: string, by: AuditActor): Promise<number> {
    if (!this.#approvals) return 0;
    let n = 0;
    for (const pending of this.#approvals.list()) {
      if (!pending.source.startsWith(`${packId}/`)) continue;
      try {
        await this.#approvals.cancel(pending.id, by);
        n++;
      } catch (err) {
        if (!(err instanceof NotPendingError)) this.#report(err);
      }
    }
    return n;
  }

  async #purgeSchedules(packId: string): Promise<number> {
    if (!this.#scheduler) return 0;
    let n = 0;
    for (const task of this.#scheduler.list()) {
      if (task.id.startsWith(`${packId}_`) && (await this.#scheduler.remove(task.id))) n++;
    }
    return n;
  }

  #context(pack: Pack, module: Readonly<FeatureModule>, unit: FeatureUnit): FeatureContext {
    const packId = pack.manifest.id;
    const featureId = module.id;
    const actor: AuditActor = Object.freeze({ type: "feature", id: `${packId}/${featureId}` });
    const host = this;
    const ctx: FeatureContext = {
      workspaceId: this.workspaceId,
      packId,
      featureId,
      folder: this.#folder,
      items: this.#items ? packItems(this.#items, unit) : null,
      terminal: this.#terminal ? packTerminal(this.#terminal, unit) : null,
      actor,
      signal: unit.controller.signal,
      bus: this.#bus ? packBus(this.#bus, packId, unit) : null,
      scheduler: this.#scheduler ? packScheduler(this.#scheduler, packId, featureId, unit) : null,
      approvals: this.#approvals ? packApprovals(this.#approvals, this.#audit, actor, unit) : null,
      async audit(input) {
        unit.guard();
        requireNamespace(input.action, packId, "audit action");
        return host.#audit.record({ ...input, actor });
      },
      registerNoteType(type, schema) {
        unit.guard();
        const notes = host.#notes;
        if (!notes) throw new Error("this host has no note schema registry");
        notes.register(type, schema);
        unit.track(() => {
          notes.unregister(type);
        });
      },
      contribute(point, localId, value) {
        unit.guard();
        requireLocalId(localId);
        const remove = host.#extensions.add(point, {
          id: `${packId}.${localId}`,
          pack_id: packId,
          feature_id: featureId,
          value,
        });
        unit.track(remove);
      },
      onDispose(fn) {
        unit.track(fn);
      },
      label(key, opts) {
        return host.label(key, opts);
      },
      connectorCapabilities(kind) {
        return host.#capabilities(kind);
      },
    };
    return Object.freeze(ctx);
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    return this.#lock.run("host", fn);
  }

  #emit<S extends z.ZodType>(topic: Topic<S>, payload: z.input<S>): void {
    if (!this.#bus) return;
    this.#bus.publish(topic, payload).catch((err: unknown) => this.#report(err));
  }

  #report(err: unknown): void {
    try {
      this.#onError(err);
    } catch {
      // A throwing reporter must not break the host.
    }
  }

  #requireOpen(): void {
    if (this.#closed) throw new Error("pack host is closed");
  }
}

/** Nothing is read, and nobody is told of a change, after the feature unloaded. */
function packItems(items: ConnectedItems, unit: FeatureUnit): ConnectedItems {
  return Object.freeze({
    workspaceId: items.workspaceId,
    connectors(kind: string) {
      unit.guard();
      return items.connectors(kind);
    },
    async list(connectorId: string) {
      unit.guard();
      return items.list(connectorId);
    },
    async get(connectorId: string, sourceId: string) {
      unit.guard();
      return items.get(connectorId, sourceId);
    },
    subscribe(listener: SyncedItemsListener) {
      unit.guard();
      const stop = items.subscribe(listener);
      unit.track(stop);
      return stop;
    },
  });
}

function packTerminal(terminal: TerminalView, unit: FeatureUnit): TerminalView {
  return Object.freeze({
    workspaceId: terminal.workspaceId,
    async list() {
      unit.guard();
      return terminal.list();
    },
    subscribe(changed: () => void) {
      unit.guard();
      const stop = terminal.subscribe(changed);
      unit.track(stop);
      return stop;
    },
  });
}

function packBus(bus: WorkspaceBus, packId: string, unit: FeatureUnit): PackBus {
  return Object.freeze({
    async publish<S extends z.ZodType>(topic: Topic<S>, payload: z.input<S>) {
      unit.guard();
      requireNamespace(topic.name, packId, "topic");
      return bus.publish(topic, payload);
    },
    subscribe(topic: Topic | string, handler: BusHandler<never>): Subscription {
      unit.guard();
      const sub = bus.subscribe(topic as string, handler as BusHandler);
      unit.track(() => sub.unsubscribe());
      return sub;
    },
  }) as PackBus;
}

function packScheduler(
  scheduler: Scheduler,
  packId: string,
  featureId: string,
  unit: FeatureUnit,
): PackScheduler {
  const prefix = `${packId}_${featureId}_`;
  const fullId = (id: string) => {
    requireLocalId(id);
    return `${prefix}${id}`;
  };
  return Object.freeze({
    register<S extends z.ZodType>(handler: TaskHandler<S>) {
      unit.guard();
      const kind = `${packId}.${handler.kind}`;
      const wrapped: TaskHandler<S> = {
        kind,
        payload: handler.payload,
        run: (c) => handler.run(c),
        ...(handler.maxAttempts === undefined ? {} : { maxAttempts: handler.maxAttempts }),
        ...(handler.timeoutMs === undefined ? {} : { timeoutMs: handler.timeoutMs }),
        ...(handler.backoffMs === undefined ? {} : { backoffMs: handler.backoffMs }),
        ...(handler.onInterrupt === undefined ? {} : { onInterrupt: handler.onInterrupt }),
      };
      scheduler.register(wrapped);
      unit.track(() => {
        scheduler.unregister(kind);
      });
    },
    async upsert(input: Omit<UpsertTaskInput, "source"> & { id: string }) {
      unit.guard();
      return scheduler.upsert({
        ...input,
        id: fullId(input.id),
        kind: `${packId}.${input.kind}`,
        source: `${packId}/${featureId}`,
      });
    },
    async remove(id: string) {
      unit.guard();
      return scheduler.remove(fullId(id));
    },
    list() {
      unit.guard();
      return scheduler.list().filter((t) => t.id.startsWith(prefix));
    },
  });
}

function packApprovals(
  gate: ApprovalGate,
  audit: AuditLog,
  actor: AuditActor,
  unit: FeatureUnit,
): PackApprovals {
  const source = actor.id;
  const submitted = new Set<string>();
  const owns = (id: string) =>
    submitted.has(id) || gate.list().some((p) => p.id === id && p.source === source);
  const submit = async (input: Omit<SubmitInput, "requested_by" | "source">) => {
    unit.guard();
    const pending = await gate.submit({ ...input, requested_by: actor, source });
    submitted.add(pending.id);
    return pending;
  };
  return Object.freeze({
    submit,
    async request(input: Omit<SubmitInput, "requested_by" | "source">) {
      const pending = await submit(input);
      return gate.awaitDecision(pending.id);
    },
    async awaitDecision(id: string) {
      unit.guard();
      if (!owns(id)) throw new NotPendingError(id);
      return gate.awaitDecision(id);
    },
    async cancel(id: string) {
      unit.guard();
      if (!owns(id)) throw new NotPendingError(id);
      return gate.cancel(id, actor);
    },
    async execute<T>(approval: Approval, action: ActionSpecInput, fn: () => Promise<T>) {
      unit.guard();
      const by = (approval as { requested_by?: Partial<AuditActor> } | null)?.requested_by;
      if (by?.type !== actor.type || by.id !== actor.id) {
        const approvalId = (approval as { id?: unknown } | null)?.id;
        await audit.record({
          actor,
          action: "act.denied",
          outcome: "denied",
          data: {
            reason: "foreign",
            approval_id: typeof approvalId === "string" ? approvalId : null,
          },
        });
        throw new ApprovalDeniedError("foreign");
      }
      return gate.execute(approval, action, fn);
    },
    list() {
      unit.guard();
      return gate.list().filter((p) => p.source === source);
    },
  });
}

function statusOf(entry: EnabledPack): PackStatus {
  return Object.freeze({
    id: entry.pack.manifest.id,
    version: entry.pack.manifest.version,
    name: entry.pack.manifest.name,
    features: Object.freeze(
      entry.features.map((f) =>
        Object.freeze({
          id: f.module.id,
          state: f.state,
          ...(f.reason === undefined ? {} : { reason: f.reason }),
        }),
      ),
    ),
  });
}

function setState(feature: LoadedFeature, state: FeatureState, reason?: string): void {
  feature.state = state;
  if (reason === undefined) delete feature.reason;
  else feature.reason = reason;
}

function requireNamespace(name: string, packId: string, what: string): void {
  if (!name.startsWith(`${packId}.`)) {
    throw new Error(`${what} ${JSON.stringify(name)} must start with "${packId}."`);
  }
}

function requireLocalId(id: string): void {
  if (!LOCAL_ID.test(id)) throw new Error(`invalid local id: ${JSON.stringify(id)}`);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}
