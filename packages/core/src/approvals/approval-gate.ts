import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  type AuditActor,
  type AuditInput,
  type AuditLog,
  auditActorSchema,
} from "../audit/audit-log.ts";
import { type Clock, systemClock, type TimerHandle } from "../clock.ts";
import { operationalShape, WorkspaceMismatchError } from "../entities/jobs.ts";
import { defineTopic, type EventBus, type WorkspaceBus } from "../events/bus.ts";
import { CorruptRecordError, JsonStore } from "../storage/json-store.ts";
import { canonicalJson, sha256Json } from "../util/canonical-json.ts";
import { KeyedLock } from "../util/keyed-lock.ts";

export const DEFAULT_PENDING_TTL_MS = 7 * 86_400_000;
export const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;
export const SWEEP_INTERVAL_MS = 60_000;

const DOTTED = /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/;
const isoInstant = z.iso.datetime({ offset: true });

/** Exactly what will run. Its hash is what gets approved. */
export const actionSpecSchema = z.object({
  /** Dotted operation name, for example `message.send`. */
  type: z.string().regex(DOTTED),
  /** What it acts on: a connector id plus address, a path. Shown to the user. */
  target: z.string().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type ActionSpec = z.output<typeof actionSpecSchema>;
export type ActionSpecInput = z.input<typeof actionSpecSchema>;

export const pendingActionSchema = z.looseObject({
  ...operationalShape,
  requested_by: auditActorSchema,
  title: z.string().min(1),
  summary: z.string().optional(),
  action: actionSpecSchema,
  payload_hash: z.string().regex(/^[0-9a-f]{64}$/),
  expires_at: isoInstant,
});
export type PendingAction = z.output<typeof pendingActionSchema>;

export interface SubmitInput {
  title: string;
  summary?: string;
  action: ActionSpecInput;
  requested_by: AuditActor;
  /** Feature or connector id that raised it. */
  source: string;
  /** How long the request waits for a decision. Default 7 days. */
  ttlMs?: number;
}

/** Issued only by the inbox. Frozen. Only the exact object the gate issued is accepted. */
export interface Approval {
  readonly kind: "approval";
  readonly id: string;
  readonly pending_id: string;
  readonly workspace_id: string;
  readonly payload_hash: string;
  readonly action: Readonly<ActionSpec>;
  readonly requested_by: AuditActor;
  readonly approved_by: AuditActor;
  readonly approved_at: string;
  readonly expires_at: string;
  readonly note?: string;
}

export interface Rejection {
  readonly kind: "rejection";
  readonly pending_id: string;
  readonly workspace_id: string;
  readonly reason: "rejected" | "cancelled" | "expired";
  readonly by: AuditActor;
  readonly at: string;
  readonly note?: string;
}

export type Decision = Approval | Rejection;

/**
 * `foreign`: a pack feature presented an approval issued for someone else's
 * request. `not_enabled`: the connector or action type is not enabled for act.
 */
export type DenialReason =
  | "not_issued"
  | "used"
  | "expired"
  | "paused"
  | "mismatch"
  | "foreign"
  | "not_enabled";

export class ApprovalDeniedError extends Error {
  readonly reason: DenialReason;
  constructor(reason: DenialReason) {
    super(`act denied: ${reason}`);
    this.name = "ApprovalDeniedError";
    this.reason = reason;
  }
}

export class NotPendingError extends Error {
  constructor(id: string) {
    super(`no pending action ${id} (already resolved, expired, or lost to a restart)`);
    this.name = "NotPendingError";
  }
}

/** The only place decisions are made. Handed out once, to the daemon's UI and owner CLI routes. */
export interface ApprovalInbox {
  list(): PendingAction[];
  approve(id: string, opts: { by: AuditActor; note?: string }): Promise<Approval>;
  reject(id: string, opts: { by: AuditActor; note?: string }): Promise<Rejection>;
}

export const approvalRequestedTopic = defineTopic(
  "approval.requested",
  z.object({
    pending_id: z.string(),
    title: z.string(),
    type: z.string(),
    target: z.string(),
    pending_count: z.number().int(),
  }),
);
export const approvalResolvedTopic = defineTopic(
  "approval.resolved",
  z.object({
    pending_id: z.string(),
    outcome: z.enum(["approved", "rejected", "cancelled", "expired"]),
    pending_count: z.number().int(),
  }),
);

export interface ApprovalGateOptions {
  /** The workspace's `.deskos` folder. Records go in `approvals/` under it. */
  internalDir: string;
  workspaceId: string;
  /** Must belong to the same workspace. */
  audit: AuditLog;
  clock?: Clock;
  bus?: EventBus;
  newId?: () => string;
  /** Time an approval stays usable after it is granted. Default 15 minutes. */
  approvalTtlMs?: number;
  /** Errors with no caller to throw to (sweep, corrupt records). */
  onError?: (err: unknown) => void;
}

interface Issued {
  approval: Approval;
  used: boolean;
}

const SYSTEM: AuditActor = Object.freeze({ type: "system", id: "approval-gate" });

/**
 * Per-workspace gate for every `act` (SPEC 9.2). Design and guarantees:
 * DECISIONS.md "ApprovalGate and audit log (M1-T04)".
 */
export class ApprovalGate {
  readonly workspaceId: string;
  readonly #store: JsonStore<typeof pendingActionSchema>;
  readonly #audit: AuditLog;
  readonly #clock: Clock;
  readonly #bus: WorkspaceBus | null;
  readonly #newId: () => string;
  readonly #approvalTtlMs: number;
  readonly #onError: (err: unknown) => void;
  readonly #lock = new KeyedLock();
  readonly #pending = new Map<string, PendingAction>();
  readonly #decisions = new Map<string, Decision>();
  readonly #waiters = new Map<string, ((d: Decision) => void)[]>();
  readonly #issued = new Map<string, Issued>();
  #sweepTimer: TimerHandle | null = null;
  #inboxClaimed = false;
  #started = false;
  #paused = false;

  constructor(opts: ApprovalGateOptions) {
    if (opts.workspaceId.length === 0) throw new Error("workspaceId is required");
    if (opts.audit.workspaceId !== opts.workspaceId) {
      throw new Error("audit log belongs to another workspace");
    }
    this.workspaceId = opts.workspaceId;
    this.#audit = opts.audit;
    this.#clock = opts.clock ?? systemClock;
    this.#store = new JsonStore(path.join(opts.internalDir, "approvals"), pendingActionSchema, {
      clock: this.#clock,
    });
    this.#bus = opts.bus ? opts.bus.forWorkspace(opts.workspaceId) : null;
    this.#newId = opts.newId ?? randomUUID;
    this.#approvalTtlMs = opts.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.#onError = opts.onError ?? (() => {});
  }

  /** Loads pending actions left by the last run, expires stale ones, starts the sweep timer. */
  async start(): Promise<void> {
    if (this.#started) throw new Error("approval gate already started");
    this.#started = true;
    for (const id of await this.#store.ids()) {
      try {
        const record = await this.#store.get(id);
        if (record && record.workspace_id !== this.workspaceId) {
          throw new WorkspaceMismatchError(id, this.workspaceId, record.workspace_id);
        }
        if (record) this.#pending.set(id, deepFreeze(record));
      } catch (err) {
        if (!(err instanceof CorruptRecordError || err instanceof WorkspaceMismatchError))
          throw err;
        this.#report(err);
        await this.#audit.record({
          actor: SYSTEM,
          action: "approval.invalid-record",
          outcome: "error",
          target: id,
          data: { reason: err.message },
        });
      }
    }
    await this.sweep();
    this.#sweepTimer = this.#clock.setInterval(() => {
      this.sweep().catch((err: unknown) => this.#report(err));
    }, SWEEP_INTERVAL_MS);
  }

  /** Stops the sweep timer. Pending actions stay on disk for the next start. */
  close(): void {
    this.#sweepTimer?.cancel();
    this.#sweepTimer = null;
  }

  /** Hands out the one inbox. Throws on any later call. */
  claimInbox(): ApprovalInbox {
    if (this.#inboxClaimed) throw new Error("approval inbox already claimed");
    this.#inboxClaimed = true;
    return Object.freeze({
      list: () => this.list(),
      approve: async (id: string, opts: { by: AuditActor; note?: string }) =>
        this.#approve(id, opts),
      reject: async (id: string, opts: { by: AuditActor; note?: string }) =>
        this.#reject(id, "rejected", requireUser(opts.by), opts.note),
    });
  }

  /** Records a request for the inbox. Does not wait for a decision. */
  async submit(input: SubmitInput): Promise<PendingAction> {
    this.#requireStarted();
    // Round trip through JSON: the record in memory is exactly what is on disk
    // and shares nothing with the caller, so a later edit to the caller's
    // object cannot change what the inbox shows.
    const action = actionSpecSchema.parse(JSON.parse(canonicalJson(input.action)));
    const requestedBy = auditActorSchema.parse(input.requested_by);
    const ttl = input.ttlMs ?? DEFAULT_PENDING_TTL_MS;
    if (!(Number.isInteger(ttl) && ttl > 0)) throw new Error("ttlMs must be a positive integer");
    const now = this.#clock.now();
    const id = this.#newId();
    const record = deepFreeze(
      pendingActionSchema.parse({
        id,
        workspace_id: this.workspaceId,
        created_at: iso(now),
        updated_at: iso(now),
        source: input.source,
        requested_by: requestedBy,
        title: input.title,
        ...(input.summary === undefined ? {} : { summary: input.summary }),
        action,
        payload_hash: this.#hash(action),
        expires_at: iso(now + ttl),
      }),
    );
    // Audit first: a request never reaches the inbox without a trail.
    await this.#audit.record({
      actor: requestedBy,
      action: "approval.requested",
      outcome: "info",
      target: action.target,
      refs: { outputs: [id] },
      data: {
        pending_id: id,
        type: action.type,
        title: record.title,
        payload_hash: record.payload_hash,
      },
    });
    await this.#store.put(id, record);
    this.#pending.set(id, record);
    this.#emit(approvalRequestedTopic, {
      pending_id: id,
      title: record.title,
      type: action.type,
      target: action.target,
      pending_count: this.#pending.size,
    });
    return record;
  }

  /**
   * Resolves when the request is decided, cancelled, or expires. Throws
   * NotPendingError if the id is unknown, which includes a request decided
   * before a restart: ask again.
   */
  awaitDecision(id: string): Promise<Decision> {
    this.#requireStarted();
    const known = this.#decisions.get(id);
    if (known) return Promise.resolve(known);
    if (!this.#pending.has(id)) return Promise.reject(new NotPendingError(id));
    return new Promise((resolve) => {
      const list = this.#waiters.get(id) ?? [];
      list.push(resolve);
      this.#waiters.set(id, list);
    });
  }

  /** submit plus awaitDecision (the SPEC 4.5 shape). */
  async request(input: SubmitInput): Promise<Decision> {
    const pending = await this.submit(input);
    return this.awaitDecision(pending.id);
  }

  /** The requester withdraws a request. */
  async cancel(id: string, by: AuditActor): Promise<Rejection> {
    this.#requireStarted();
    return this.#reject(id, "cancelled", auditActorSchema.parse(by));
  }

  /** Pending actions, oldest first. */
  list(): PendingAction[] {
    this.#requireStarted();
    return [...this.#pending.values()].sort((a, b) =>
      a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1,
    );
  }

  /**
   * The only way to run an act. Checks the approval, burns it, audits, then
   * calls fn. Throws ApprovalDeniedError (after auditing the denial) when the
   * approval is not one this gate issued, is used, expired, does not match
   * `action`, or the kill switch is on.
   */
  async execute<T>(approval: Approval, action: ActionSpecInput, fn: () => Promise<T>): Promise<T> {
    this.#requireStarted();
    const issued =
      approval === null || typeof approval !== "object" ? undefined : this.#issued.get(approval.id);
    const denial = this.#check(issued, approval, action);
    if (denial) {
      const target = safeTarget(action);
      await this.#audit.record({
        actor: issued?.approval.requested_by ?? SYSTEM,
        action: "act.denied",
        outcome: "denied",
        ...(target === undefined ? {} : { target }),
        data: { reason: denial, approval_id: safeId(approval), type: safeType(action) },
      });
      throw new ApprovalDeniedError(denial);
    }
    const granted = (issued as Issued).approval;
    const base: Omit<AuditInput, "action" | "outcome"> = {
      actor: granted.requested_by,
      target: granted.action.target,
      refs: { inputs: [granted.id, granted.pending_id] },
      data: { type: granted.action.type, payload_hash: granted.payload_hash },
    };
    await this.#audit.record({ ...base, action: "act.started", outcome: "info" });
    let result: T;
    try {
      result = await fn();
    } catch (err) {
      await this.#audit
        .record({
          ...base,
          action: "act.executed",
          outcome: "error",
          data: { ...base.data, error: errorMessage(err) },
        })
        .catch((e: unknown) => this.#report(e));
      throw err;
    }
    await this.#audit
      .record({ ...base, action: "act.executed", outcome: "ok" })
      .catch((e: unknown) => this.#report(e));
    return result;
  }

  /** Kill switch: every execute is denied until resume. Requests and decisions still work. */
  pause(): void {
    this.#paused = true;
  }

  resume(): void {
    this.#paused = false;
  }

  get paused(): boolean {
    return this.#paused;
  }

  /** Expires stale requests and forgets stale approvals. Runs on a timer; public for tests. */
  async sweep(): Promise<void> {
    const now = this.#clock.now();
    for (const record of [...this.#pending.values()]) {
      if (Date.parse(record.expires_at) <= now) {
        await this.#reject(record.id, "expired", SYSTEM).catch((err: unknown) => {
          if (!(err instanceof NotPendingError)) this.#report(err);
        });
      }
    }
    for (const [id, issued] of this.#issued) {
      if (Date.parse(issued.approval.expires_at) <= now) this.#issued.delete(id);
    }
    for (const [id, decision] of this.#decisions) {
      const at = decision.kind === "approval" ? decision.approved_at : decision.at;
      if (Date.parse(at) + this.#approvalTtlMs <= now) this.#decisions.delete(id);
    }
  }

  /** Synchronous, so the burn below cannot race a second execute. */
  #check(
    issued: Issued | undefined,
    approval: Approval,
    action: ActionSpecInput,
  ): DenialReason | null {
    if (!issued || issued.approval !== approval) return "not_issued";
    if (issued.used) return "used";
    if (Date.parse(approval.expires_at) <= this.#clock.now()) return "expired";
    if (this.#paused) return "paused";
    const parsed = actionSpecSchema.safeParse(action);
    let hash: string | null = null;
    try {
      hash = parsed.success ? this.#hash(parsed.data) : null;
    } catch {
      hash = null;
    }
    // An edit after approval burns the approval: what was approved is what runs.
    issued.used = true;
    return hash === approval.payload_hash ? null : "mismatch";
  }

  #approve(id: string, opts: { by: AuditActor; note?: string }): Promise<Approval> {
    this.#requireStarted();
    const by = requireUser(opts.by);
    return this.#lock.run(id, async () => {
      const record = this.#pending.get(id);
      if (!record) throw new NotPendingError(id);
      const now = this.#clock.now();
      if (Date.parse(record.expires_at) <= now) {
        await this.#settle(record, this.#rejection(id, "expired", SYSTEM, now));
        throw new NotPendingError(id);
      }
      const approval: Approval = deepFreeze({
        kind: "approval",
        id: this.#newId(),
        pending_id: id,
        workspace_id: this.workspaceId,
        payload_hash: record.payload_hash,
        action: structuredClone(record.action),
        requested_by: record.requested_by,
        approved_by: by,
        approved_at: iso(now),
        expires_at: iso(now + this.#approvalTtlMs),
        ...(opts.note === undefined ? {} : { note: opts.note }),
      });
      await this.#settle(record, approval);
      return approval;
    });
  }

  #reject(
    id: string,
    reason: Rejection["reason"],
    by: AuditActor,
    note?: string,
  ): Promise<Rejection> {
    this.#requireStarted();
    return this.#lock.run(id, async () => {
      const record = this.#pending.get(id);
      if (!record) throw new NotPendingError(id);
      const now = this.#clock.now();
      const expired = reason !== "expired" && Date.parse(record.expires_at) <= now;
      const rejection = expired
        ? this.#rejection(id, "expired", SYSTEM, now)
        : this.#rejection(id, reason, by, now, note);
      await this.#settle(record, rejection);
      if (expired) throw new NotPendingError(id);
      return rejection;
    });
  }

  #rejection(
    id: string,
    reason: Rejection["reason"],
    by: AuditActor,
    now: number,
    note?: string,
  ): Rejection {
    return deepFreeze({
      kind: "rejection",
      pending_id: id,
      workspace_id: this.workspaceId,
      reason,
      by,
      at: iso(now),
      ...(note === undefined ? {} : { note }),
    });
  }

  /** Under the record's lock: audit (with the full record), delete, then notify. */
  async #settle(record: PendingAction, full: Decision): Promise<void> {
    const outcome = full.kind === "approval" ? "approved" : full.reason;
    await this.#audit.record({
      actor: full.kind === "approval" ? full.approved_by : full.by,
      action: `approval.${outcome}`,
      outcome: "info",
      target: record.action.target,
      refs: { inputs: [record.id], ...(full.kind === "approval" ? { outputs: [full.id] } : {}) },
      data: {
        pending: record,
        ...(full.kind === "approval" ? { approval_id: full.id, expires_at: full.expires_at } : {}),
        ...(full.note === undefined ? {} : { note: full.note }),
      },
    });
    await this.#store.delete(record.id);
    this.#pending.delete(record.id);
    this.#decisions.set(record.id, full);
    if (full.kind === "approval") this.#issued.set(full.id, { approval: full, used: false });
    for (const resolve of this.#waiters.get(record.id) ?? []) resolve(full);
    this.#waiters.delete(record.id);
    this.#emit(approvalResolvedTopic, {
      pending_id: record.id,
      outcome,
      pending_count: this.#pending.size,
    });
  }

  #hash(action: ActionSpec): string {
    return sha256Json({
      workspace_id: this.workspaceId,
      type: action.type,
      target: action.target,
      params: action.params,
    });
  }

  #emit<S extends z.ZodType>(topic: { name: string; schema: S }, payload: z.input<S>): void {
    if (!this.#bus) return;
    this.#bus.publish(topic, payload).catch((err: unknown) => this.#report(err));
  }

  #report(err: unknown): void {
    try {
      this.#onError(err);
    } catch {
      // A throwing reporter must not break the gate.
    }
  }

  #requireStarted(): void {
    if (!this.#started) throw new Error("call start() first");
  }
}

function requireUser(by: AuditActor): AuditActor {
  const actor = auditActorSchema.parse(by);
  if (actor.type !== "user") throw new Error("only a user can decide an approval");
  return actor;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}

/** Fields of untrusted input, read defensively for the denial audit entry. */
function safeTarget(action: unknown): string | undefined {
  const t = (action as { target?: unknown } | null)?.target;
  return typeof t === "string" && t.length > 0 ? t : undefined;
}

function safeType(action: unknown): string | null {
  const t = (action as { type?: unknown } | null)?.type;
  return typeof t === "string" ? t : null;
}

function safeId(approval: unknown): string | null {
  const id = (approval as { id?: unknown } | null)?.id;
  return typeof id === "string" ? id : null;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
