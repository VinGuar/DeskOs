import {
  type ActionSpec,
  type Approval,
  ApprovalDeniedError,
  type ApprovalGate,
} from "../approvals/approval-gate.ts";
import type { AuditActor, AuditLog } from "../audit/audit-log.ts";
import type { Capability } from "../capabilities.ts";
import { type Clock, systemClock } from "../clock.ts";
import type { SecretStore } from "../secrets/secret-store.ts";
import {
  type ActRequest,
  type ActResult,
  actResultSchema,
  type Connector,
  type ConnectorConfig,
  type ConnectorConfigInput,
  ConnectorFailure,
  connectorConfigSchema,
  DESCRIBED_TEXT_MAX,
  DESCRIBED_TITLE_MAX,
  type Draft,
  type DraftRequest,
  draftRequestSchema,
  draftSchema,
  type FetchPage,
  fetchPageSchema,
  type Health,
  type HealthReport,
  healthSchema,
  type ItemDescription,
  itemDescriptionSchema,
  type RawItem,
  type TriageNote,
  triageNoteSchema,
  validateConnector,
} from "./connector.ts";

export const DEFAULT_CONNECTOR_CALL_TIMEOUT_MS = 60_000;

export type ConnectorErrorCode =
  | "not_found"
  | "disabled"
  | "not_supported"
  | "malformed"
  | "failed"
  | "timeout"
  /** The caller's signal ended the call. */
  | "stopped";

export class ConnectorError extends Error {
  readonly connectorId: string;
  readonly code: ConnectorErrorCode;
  constructor(connectorId: string, code: ConnectorErrorCode, detail: string) {
    super(`connector ${connectorId}: ${detail}`);
    this.name = "ConnectorError";
    this.connectorId = connectorId;
    this.code = code;
  }
}

/** Why an act cannot run now, before any approval is looked at. */
export type ActBlock =
  | "unknown_connector"
  | "no_gate"
  | "not_supported"
  | "disabled"
  | "unauthorized"
  | "act_not_enabled"
  | "type_not_enabled";

/** After a failed act: true unless it is known that nothing was changed at the source. */
export function mayHaveHappened(err: unknown): boolean {
  if (err instanceof ApprovalDeniedError) return false;
  if (ConnectorFailure.is(err)) return err.uncertain;
  return true;
}

export interface ConnectorInfo {
  readonly id: string;
  readonly kind: string;
  readonly provider: string;
  /** What the connector implements. */
  readonly implemented: readonly Capability[];
  /** What is implemented, enabled by config, and usable now. */
  readonly effective: readonly Capability[];
  readonly config: Readonly<ConnectorConfig>;
  readonly health: Health;
}

export interface ConnectorHostOptions {
  workspaceId: string;
  /** Must belong to the same workspace. */
  audit: AuditLog;
  /** Needed for act. Without it every act is denied. */
  approvals?: ApprovalGate;
  /** Needed to wipe a connector's secrets on disconnect. */
  secrets?: SecretStore;
  clock?: Clock;
  callTimeoutMs?: number;
  /** Effective capabilities may have changed. The daemon re-runs PackHost.reevaluate(). */
  onChange?: () => void;
  onError?: (err: unknown) => void;
}

interface Entry {
  connector: Connector;
  config: ConnectorConfig;
  health: Health;
}

const SYSTEM: AuditActor = Object.freeze({ type: "system", id: "connector-host" });
const UNKNOWN: Health = Object.freeze({ status: "unknown", checked_at: null });

/**
 * The only holder of a workspace's connector objects. Enforces capability
 * tiers (SPEC 9.1), routes every act through the ApprovalGate, audits every
 * call by reference, and tracks health. Design: DECISIONS.md "Connectors
 * and secrets (M1-T06)".
 */
export class ConnectorHost {
  readonly workspaceId: string;
  readonly #audit: AuditLog;
  readonly #approvals: ApprovalGate | null;
  readonly #secrets: SecretStore | null;
  readonly #clock: Clock;
  readonly #timeoutMs: number;
  readonly #onChange: () => void;
  readonly #onError: (err: unknown) => void;
  readonly #entries = new Map<string, Entry>();

  constructor(opts: ConnectorHostOptions) {
    if (opts.workspaceId.length === 0) throw new Error("workspaceId is required");
    for (const [name, part] of [
      ["audit log", opts.audit],
      ["approval gate", opts.approvals],
      ["secret store", opts.secrets],
    ] as const) {
      if (part && part.workspaceId !== opts.workspaceId) {
        throw new Error(`${name} belongs to another workspace`);
      }
    }
    this.workspaceId = opts.workspaceId;
    this.#audit = opts.audit;
    this.#approvals = opts.approvals ?? null;
    this.#secrets = opts.secrets ?? null;
    this.#clock = opts.clock ?? systemClock;
    this.#timeoutMs = opts.callTimeoutMs ?? DEFAULT_CONNECTOR_CALL_TIMEOUT_MS;
    if (!(Number.isInteger(this.#timeoutMs) && this.#timeoutMs > 0)) {
      throw new Error("callTimeoutMs must be a positive integer");
    }
    this.#onChange = opts.onChange ?? (() => {});
    this.#onError = opts.onError ?? (() => {});
  }

  async add(
    connector: Connector,
    config: ConnectorConfigInput = {},
    opts: { by?: AuditActor } = {},
  ): Promise<ConnectorInfo> {
    validateConnector(connector);
    if (this.#entries.has(connector.id)) throw new Error(`connector ${connector.id} already added`);
    const parsed = connectorConfigSchema.parse(config);
    await this.#audit.record({
      actor: opts.by ?? SYSTEM,
      action: "connector.added",
      outcome: "ok",
      target: connector.id,
      data: { kind: connector.kind, provider: connector.provider, config: parsed },
    });
    const entry: Entry = { connector, config: parsed, health: UNKNOWN };
    this.#entries.set(connector.id, entry);
    this.#changed();
    return infoOf(entry);
  }

  async configure(
    id: string,
    config: ConnectorConfigInput,
    opts: { by?: AuditActor } = {},
  ): Promise<ConnectorInfo> {
    const entry = this.#get(id);
    const parsed = connectorConfigSchema.parse(config);
    await this.#audit.record({
      actor: opts.by ?? SYSTEM,
      action: "connector.configured",
      outcome: "ok",
      target: id,
      data: { before: entry.config, after: parsed },
    });
    entry.config = parsed;
    this.#changed();
    return infoOf(entry);
  }

  /** Disconnect. With wipeSecrets, deletes every secret under `connector/<id>/`. */
  async remove(
    id: string,
    opts: { by?: AuditActor; wipeSecrets?: boolean } = {},
  ): Promise<boolean> {
    if (!this.#entries.has(id)) return false;
    let wiped = 0;
    if (opts.wipeSecrets) {
      if (!this.#secrets) throw new Error("this host has no secret store to wipe");
      wiped = await this.#secrets.deletePrefix(`connector/${id}`);
    }
    this.#entries.delete(id);
    await this.#audit
      .record({
        actor: opts.by ?? SYSTEM,
        action: "connector.removed",
        outcome: "ok",
        target: id,
        data: { wiped_secrets: wiped },
      })
      .catch((err: unknown) => this.#report(err));
    this.#changed();
    return true;
  }

  get(id: string): ConnectorInfo | undefined {
    const entry = this.#entries.get(id);
    return entry ? infoOf(entry) : undefined;
  }

  list(): ConnectorInfo[] {
    return [...this.#entries.values()].map(infoOf);
  }

  /**
   * Connectors whose items Ask may read: they describe items and reading is
   * on in their config. A connector refused by its source still counts, since
   * what it brought in before is still here.
   */
  describing(): { id: string; kind: string; provider: string }[] {
    return [...this.#entries.values()]
      .filter((e) => typeof e.connector.describe === "function" && readOn(e))
      .map(({ connector: { id, kind, provider } }) => ({ id, kind, provider }));
  }

  /**
   * One of a connector's items in words, checked; null when the connector is
   * gone, does not describe, has reading off, or gives nothing usable. A reply
   * address is kept only while drafting is on. Lines are kept, but a title is
   * one line, and both are cut to size.
   */
  describe(id: string, item: RawItem): ItemDescription | null {
    const entry = this.#entries.get(id);
    if (!entry || typeof entry.connector.describe !== "function" || !readOn(entry)) return null;
    let raw: unknown;
    try {
      raw = entry.connector.describe(item);
    } catch (err) {
      this.#report(err);
      return null;
    }
    if (raw === null || typeof raw !== "object") return null;
    const given = raw as Record<string, unknown>;
    const parsed = itemDescriptionSchema.safeParse({
      ...given,
      ...(typeof given.title === "string" ? { title: oneLine(given.title) || "(untitled)" } : {}),
      ...(typeof given.text === "string" ? { text: cutText(given.text) } : {}),
    });
    if (!parsed.success) {
      this.#report(new ConnectorError(id, "malformed", "described an item in a malformed way"));
      return null;
    }
    const { reply, ...rest } = parsed.data;
    const drafts =
      entry.config.enabled &&
      entry.connector.capabilities.includes("draft") &&
      entry.config.capabilities.includes("draft");
    return reply !== undefined && drafts ? { ...rest, reply } : rest;
  }

  /**
   * What one of a connector's items asks of the owner, checked; null when the
   * connector is gone, says nothing about triage, has reading off, or gives
   * nothing usable.
   */
  triage(id: string, item: RawItem): TriageNote | null {
    const entry = this.#entries.get(id);
    if (!entry || typeof entry.connector.triage !== "function" || !readOn(entry)) return null;
    try {
      const raw = entry.connector.triage(item);
      if (raw === null) return null;
      const parsed = triageNoteSchema.safeParse(raw);
      if (parsed.success) return parsed.data;
      this.#report(
        new ConnectorError(id, "malformed", "read an item for triage in a malformed way"),
      );
    } catch (err) {
      this.#report(err);
    }
    return null;
  }

  /** Union of effective capabilities over this workspace's connectors of a kind. PackHost reads this. */
  capabilities(kind: string): Capability[] {
    const out = new Set<Capability>();
    for (const entry of this.#entries.values()) {
      if (entry.connector.kind !== kind) continue;
      for (const c of effective(entry)) out.add(c);
    }
    return [...out];
  }

  async checkHealth(id: string): Promise<Health> {
    const entry = this.#get(id);
    try {
      const report = await this.#call(entry, "health", (signal) => entry.connector.health(signal));
      const parsed = healthSchema.safeParse(report);
      this.#setHealth(
        entry,
        parsed.success ? parsed.data : { status: "error", message: "malformed health report" },
      );
    } catch (err) {
      this.#setHealth(entry, healthFromError(err));
    }
    return entry.health;
  }

  /**
   * One page of items since cursor. Requires `read`. Audited with counts, never content.
   * Ending it with `signal` says nothing about the connector's health.
   */
  async read(
    id: string,
    cursor: string | null,
    opts: { by?: AuditActor; signal?: AbortSignal } = {},
  ): Promise<FetchPage> {
    const entry = this.#get(id);
    const actor = opts.by ?? SYSTEM;
    this.#require(entry, "read");
    let page: FetchPage;
    try {
      const raw = await this.#call(
        entry,
        "read",
        (signal) => entry.connector.fetchSince(cursor, signal),
        opts.signal,
      );
      const parsed = fetchPageSchema.safeParse(raw);
      if (!parsed.success) {
        this.#setHealth(entry, {
          status: "error",
          message: "malformed response from source",
        });
        throw new ConnectorError(id, "malformed", "returned a malformed page");
      }
      page = parsed.data;
    } catch (err) {
      if (
        !(err instanceof ConnectorError && (err.code === "malformed" || err.code === "stopped"))
      ) {
        this.#setHealth(entry, healthFromError(err));
      }
      await this.#audit
        .record({
          actor,
          action: "connector.read",
          outcome: "error",
          target: id,
          data: { cursor, error: errorMessage(err) },
        })
        .catch((e: unknown) => this.#report(e));
      throw wrap(id, err);
    }
    this.#setHealth(entry, { status: "ok" });
    await this.#audit.record({
      actor,
      action: "connector.read",
      outcome: "ok",
      target: id,
      refs: { outputs: page.items.map((i) => i.source_id) },
      data: { cursor, next: page.next, count: page.items.length, more: page.more },
    });
    return page;
  }

  /** Creates a draft. Requires `draft`. Never sends anything. */
  async draft(id: string, req: DraftRequest, opts: { by?: AuditActor } = {}): Promise<Draft> {
    const entry = this.#get(id);
    const actor = opts.by ?? SYSTEM;
    this.#require(entry, "draft");
    const request = draftRequestSchema.parse(req);
    const draftFn = entry.connector.draft as NonNullable<Connector["draft"]>;
    let draft: Draft;
    try {
      const raw = await this.#call(entry, "draft", (signal) =>
        draftFn.call(entry.connector, request, signal),
      );
      const parsed = draftSchema.safeParse(raw);
      if (!parsed.success) throw new ConnectorError(id, "malformed", "returned a malformed draft");
      draft = parsed.data;
    } catch (err) {
      await this.#audit
        .record({
          actor,
          action: "connector.draft",
          outcome: "error",
          target: `${id}:${request.target}`,
          data: { type: request.type, error: errorMessage(err) },
        })
        .catch((e: unknown) => this.#report(e));
      throw wrap(id, err);
    }
    await this.#audit.record({
      actor,
      action: "connector.draft",
      outcome: "ok",
      target: `${id}:${request.target}`,
      ...(draft.id === undefined ? {} : { refs: { outputs: [draft.id] } }),
      data: { type: request.type },
    });
    return draft;
  }

  /** The action spec to put in an approval request for an act on this connector. */
  actionSpec(id: string, req: { type: string; target: string; params?: Record<string, unknown> }) {
    this.#get(id);
    return { type: req.type, target: `${id}:${req.target}`, params: req.params ?? {} };
  }

  /** Null when an approved act with this type and target would be tried now. */
  actBlock(action: Pick<ActionSpec, "type" | "target">): ActBlock | null {
    const entry = this.#entryFor(action.target);
    if (!entry) return "unknown_connector";
    if (!this.#approvals) return "no_gate";
    if (!entry.connector.capabilities.includes("act")) return "not_supported";
    if (!entry.config.enabled) return "disabled";
    const { capabilities, act_types: types } = entry.config;
    if (!capabilities.includes("act") || types.length === 0) return "act_not_enabled";
    if (!types.includes(action.type)) return "type_not_enabled";
    return entry.health.status === "unauthorized" ? "unauthorized" : null;
  }

  /**
   * Runs the act an approval was issued for. The request is rebuilt from the
   * approval itself, never from caller input. Denied (and audited) unless the
   * connector implements act, config enables act and this action type, and
   * the gate accepts the approval.
   */
  async act(approval: Approval): Promise<ActResult> {
    const spec = readSpec(approval);
    const entry = spec ? this.#entryFor(spec.target) : undefined;
    const reason = spec ? this.actBlock(spec) : "not_issued";
    if (reason !== null || !spec || !entry || !this.#approvals) {
      await this.#audit.record({
        actor: SYSTEM,
        action: "act.denied",
        outcome: "denied",
        ...(spec ? { target: spec.target } : {}),
        data: { reason, type: spec?.type ?? null },
      });
      throw new ApprovalDeniedError(
        reason === "not_issued" || reason === "unknown_connector" || reason === "no_gate"
          ? "not_issued"
          : "not_enabled",
      );
    }
    const req: ActRequest = Object.freeze({
      type: spec.type,
      target: spec.target.slice(entry.connector.id.length + 1),
      params: spec.params,
    });
    const actFn = entry.connector.act as NonNullable<Connector["act"]>;
    return this.#approvals.execute(approval, spec, async () => {
      const raw = await this.#call(entry, "act", (signal) =>
        actFn.call(entry.connector, req, approval, signal),
      ).catch((err: unknown) => {
        this.#setHealth(entry, healthFromError(err));
        throw wrap(entry.connector.id, err);
      });
      const parsed = actResultSchema.safeParse(raw ?? {});
      if (!parsed.success) {
        throw new ConnectorError(entry.connector.id, "malformed", "returned a malformed result");
      }
      return parsed.data;
    });
  }

  /** The connector an act target names: `<connector id>:<address>`. */
  #entryFor(target: string): Entry | undefined {
    const sep = target.indexOf(":");
    return sep > 0 ? this.#entries.get(target.slice(0, sep)) : undefined;
  }

  #get(id: string): Entry {
    const entry = this.#entries.get(id);
    if (!entry) throw new ConnectorError(id, "not_found", "no such connector in this workspace");
    return entry;
  }

  #require(entry: Entry, capability: "read" | "draft"): void {
    const id = entry.connector.id;
    if (!entry.connector.capabilities.includes(capability)) {
      throw new ConnectorError(id, "not_supported", `does not support ${capability}`);
    }
    if (!entry.config.enabled || !entry.config.capabilities.includes(capability)) {
      throw new ConnectorError(id, "disabled", `${capability} is turned off`);
    }
  }

  /** Runs a connector call with an abort signal and a timeout on the clock. */
  async #call<T>(
    entry: Entry,
    op: string,
    fn: (signal: AbortSignal) => Promise<T>,
    outer?: AbortSignal,
  ): Promise<T> {
    const stopped = () => new ConnectorError(entry.connector.id, "stopped", `${op} was stopped`);
    if (outer?.aborted) throw stopped();
    const controller = new AbortController();
    let onStop = () => {};
    const stop = new Promise<never>((_, reject) => {
      onStop = () => {
        // First, or the connector's own error for the abort would win.
        reject(stopped());
        controller.abort(new Error("stopped"));
      };
    });
    outer?.addEventListener("abort", onStop, { once: true });
    let timer: { cancel(): void } | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = this.#clock.setTimeout(() => {
        controller.abort(new Error("timeout"));
        reject(
          new ConnectorError(
            entry.connector.id,
            "timeout",
            `${op} took longer than ${this.#timeoutMs} ms${
              op === "act" ? ". It may have been done anyway: look there before trying again" : ""
            }`,
          ),
        );
      }, this.#timeoutMs);
    });
    try {
      return await Promise.race([
        Promise.resolve().then(() => fn(controller.signal)),
        timeout,
        stop,
      ]);
    } finally {
      outer?.removeEventListener("abort", onStop);
      (timer as { cancel(): void } | null)?.cancel();
    }
  }

  #setHealth(entry: Entry, report: HealthReport): void {
    const before = effective(entry).join(",");
    entry.health = Object.freeze({ ...report, checked_at: iso(this.#clock.now()) });
    if (effective(entry).join(",") !== before) this.#changed();
  }

  #changed(): void {
    try {
      this.#onChange();
    } catch (err) {
      this.#report(err);
    }
  }

  #report(err: unknown): void {
    try {
      this.#onError(err);
    } catch {
      // A throwing reporter must not break the host.
    }
  }
}

function readOn(entry: Entry): boolean {
  return (
    entry.config.enabled &&
    entry.connector.capabilities.includes("read") &&
    entry.config.capabilities.includes("read")
  );
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= DESCRIBED_TITLE_MAX ? line : `${line.slice(0, DESCRIBED_TITLE_MAX - 3)}...`;
}

function cutText(text: string): string {
  return text.length <= DESCRIBED_TEXT_MAX
    ? text
    : `${text.slice(0, DESCRIBED_TEXT_MAX - 6)} [cut]`;
}

/** Implemented, enabled by config, and not blocked by an auth failure. */
function effective(entry: Entry): Capability[] {
  if (!entry.config.enabled || entry.health.status === "unauthorized") return [];
  return entry.connector.capabilities.filter((c) => {
    if (!entry.config.capabilities.includes(c)) return false;
    return c !== "act" || entry.config.act_types.length > 0;
  });
}

function infoOf(entry: Entry): ConnectorInfo {
  return Object.freeze({
    id: entry.connector.id,
    kind: entry.connector.kind,
    provider: entry.connector.provider,
    implemented: Object.freeze([...entry.connector.capabilities]),
    effective: Object.freeze(effective(entry)),
    config: entry.config,
    health: entry.health,
  });
}

function readSpec(approval: unknown): ActionSpec | null {
  const action = (approval as { action?: unknown } | null)?.action as
    | Partial<ActionSpec>
    | undefined;
  if (
    !action ||
    typeof action.type !== "string" ||
    typeof action.target !== "string" ||
    typeof action.params !== "object" ||
    action.params === null
  ) {
    return null;
  }
  return action as ActionSpec;
}

function healthFromError(err: unknown): HealthReport {
  if (ConnectorFailure.is(err)) {
    return {
      status: err.status,
      message: err.message.slice(0, 500),
      ...(err.retryAfterMs === undefined ? {} : { retry_after_ms: err.retryAfterMs }),
    };
  }
  if (err instanceof ConnectorError && err.code === "timeout") {
    return { status: "error", message: err.message };
  }
  return { status: "error", message: errorMessage(err).slice(0, 500) };
}

function wrap(id: string, err: unknown): unknown {
  if (err instanceof ConnectorError || ConnectorFailure.is(err)) return err;
  return new ConnectorError(id, "failed", errorMessage(err));
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}
