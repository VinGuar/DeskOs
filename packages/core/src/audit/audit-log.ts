import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.ts";
import { JsonlLog } from "../storage/jsonl-log.ts";

export const AUDIT_ACTOR_TYPES = ["user", "agent", "system", "feature", "connector"] as const;
export type AuditActorType = (typeof AUDIT_ACTOR_TYPES)[number];

export const auditActorSchema = z.object({
  type: z.enum(AUDIT_ACTOR_TYPES),
  id: z.string().min(1),
});
export type AuditActor = z.output<typeof auditActorSchema>;

export const AUDIT_OUTCOMES = ["ok", "denied", "error", "info"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/** Dotted lowercase, like bus topics: `approval.approved`, `act.denied`. */
const ACTION_NAME = /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/;

export const auditEntrySchema = z.looseObject({
  id: z.string().min(1),
  at: z.iso.datetime({ offset: true }),
  workspace_id: z.string().min(1),
  actor: auditActorSchema,
  action: z.string().regex(ACTION_NAME),
  outcome: z.enum(AUDIT_OUTCOMES),
  /** What was acted on: an id, a path, a connector target. */
  target: z.string().min(1).optional(),
  /** Inputs and outputs by reference (ids, paths), not content. */
  refs: z
    .object({
      inputs: z.array(z.string()).optional(),
      outputs: z.array(z.string()).optional(),
    })
    .optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type AuditEntry = z.output<typeof auditEntrySchema>;

export interface AuditInput {
  actor: AuditActor;
  action: string;
  outcome: AuditOutcome;
  target?: string;
  refs?: { inputs?: string[]; outputs?: string[] };
  data?: Record<string, unknown>;
}

export interface AuditFilter {
  /** Exact action name, or `prefix.*`. */
  action?: string;
  actorType?: AuditActorType;
  /** ISO instants, inclusive. */
  since?: string;
  until?: string;
}

export const REDACTED = "[redacted]";

/** Normalized key fragments that mark a value as secret. */
const SECRET_KEY_PARTS = [
  "password",
  "passwd",
  "passphrase",
  "secret",
  "token",
  "apikey",
  "accesskey",
  "privatekey",
  "authorization",
  "cookie",
  "credential",
  "sessionid",
];

function isSecretKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SECRET_KEY_PARTS.some((part) => k.includes(part));
}

/**
 * Default redactor: replaces string, object, and array values stored under
 * secret-looking keys with `[redacted]`. Numbers and booleans are kept, so
 * `max_tokens: 4000` survives. A stand-in until the SPEC 9.6 pattern-based
 * redaction layer exists; that layer plugs into AuditLogOptions.redact.
 */
export function redactSecretKeys<T>(value: T): T {
  return walk(value) as T;
}

function walk(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(walk);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    const hide = isSecretKey(key) && v !== null && (typeof v === "string" || typeof v === "object");
    out[key] = hide ? REDACTED : walk(v);
  }
  return out;
}

export interface AuditLogOptions {
  /** The workspace's `.deskos` folder. The log is `audit.jsonl` in it. */
  internalDir: string;
  workspaceId: string;
  clock?: Clock;
  newId?: () => string;
  /** Segment size before rotation. Default 10 MB. Segments also rotate daily. */
  maxBytes?: number;
  /** Applied to `data` before every write. Default redactSecretKeys. */
  redact?: (data: Record<string, unknown>) => Record<string, unknown>;
}

/** Append-only audit trail for one workspace (SPEC 9.3). */
export class AuditLog {
  readonly workspaceId: string;
  readonly #log: JsonlLog<typeof auditEntrySchema>;
  readonly #clock: Clock;
  readonly #newId: () => string;
  readonly #redact: (data: Record<string, unknown>) => Record<string, unknown>;

  constructor(opts: AuditLogOptions) {
    if (opts.workspaceId.length === 0) throw new Error("workspaceId is required");
    this.workspaceId = opts.workspaceId;
    this.#clock = opts.clock ?? systemClock;
    this.#newId = opts.newId ?? randomUUID;
    this.#redact = opts.redact ?? redactSecretKeys;
    this.#log = new JsonlLog(path.join(opts.internalDir, "audit.jsonl"), auditEntrySchema, {
      clock: this.#clock,
      rotateDaily: true,
      ...(opts.maxBytes === undefined ? {} : { maxBytes: opts.maxBytes }),
    });
  }

  /** Path of the active log file. */
  get file(): string {
    return this.#log.file;
  }

  record(input: AuditInput): Promise<AuditEntry> {
    const { data, ...rest } = input;
    return this.#log.append({
      ...rest,
      ...(data === undefined ? {} : { data: this.#redact(data) }),
      id: this.#newId(),
      at: new Date(this.#clock.now()).toISOString(),
      workspace_id: this.workspaceId,
    });
  }

  /**
   * Entries oldest first. Unreadable lines are listed in `skipped`. Entries
   * stamped with another workspace are never returned, only counted.
   */
  async read(filter: AuditFilter = {}): Promise<{
    entries: AuditEntry[];
    skipped: { file: string; line: number }[];
    foreign: number;
  }> {
    const { records, skipped } = await this.#log.read();
    const entries: AuditEntry[] = [];
    let foreign = 0;
    for (const entry of records) {
      if (entry.workspace_id !== this.workspaceId) foreign++;
      else if (matches(entry, filter)) entries.push(entry);
    }
    return { entries, skipped, foreign };
  }
}

function matches(entry: AuditEntry, f: AuditFilter): boolean {
  if (f.action !== undefined) {
    const ok = f.action.endsWith(".*")
      ? entry.action.startsWith(f.action.slice(0, -1))
      : entry.action === f.action;
    if (!ok) return false;
  }
  if (f.actorType !== undefined && entry.actor.type !== f.actorType) return false;
  const at = Date.parse(entry.at);
  if (f.since !== undefined && at < Date.parse(f.since)) return false;
  if (f.until !== undefined && at > Date.parse(f.until)) return false;
  return true;
}
