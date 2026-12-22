import { z } from "zod";

const actor = z.looseObject({ type: z.string(), id: z.string() });

export const workspaceSummarySchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  type: z.string(),
});
export type WorkspaceSummary = z.output<typeof workspaceSummarySchema>;

export const pendingActionSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  summary: z.string().optional(),
  created_at: z.string(),
  expires_at: z.string(),
  source: z.string(),
  requested_by: actor,
  action: z.looseObject({
    type: z.string(),
    target: z.string(),
    params: z.record(z.string(), z.unknown()),
  }),
});
export type PendingActionView = z.output<typeof pendingActionSchema>;

export const auditEntrySchema = z.looseObject({
  id: z.string(),
  at: z.string(),
  actor,
  action: z.string(),
  outcome: z.string(),
  target: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type AuditEntryView = z.output<typeof auditEntrySchema>;

export const featureStatusSchema = z.looseObject({
  id: z.string(),
  state: z.string(),
  reason: z.string().optional(),
});
export const packStatusSchema = z.looseObject({
  id: z.string(),
  version: z.string(),
  name: z.string(),
  features: z.array(featureStatusSchema),
});
export type PackStatusView = z.output<typeof packStatusSchema>;

export const panelSchema = z.looseObject({
  id: z.string(),
  pack_id: z.string(),
  feature_id: z.string(),
  value: z.looseObject({
    title: z.string(),
    component: z.string(),
    description: z.string().optional(),
    size: z.enum(["small", "medium", "large"]).default("medium"),
  }),
});
export type PanelView = z.output<typeof panelSchema>;

const nullableNumber = z.number().nullable();

export const jobViewSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  instructions: z.string(),
  state: z.string(),
  source: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  provider: z.string().optional(),
  target: z.string().optional(),
  model: z.string().optional(),
  budget: z
    .looseObject({
      max_wall_ms: z.number().optional(),
      max_cost_usd: z.number().optional(),
      max_tokens: z.number().optional(),
      max_files_changed: z.number().optional(),
    })
    .default({}),
  sandbox: z
    .looseObject({
      provider: z.string(),
      path: z.string(),
      created_at: z.string(),
      meta: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  error: z.string().optional(),
  last_run: z
    .looseObject({
      outcome: z.string(),
      finished_at: z.string(),
      cost_usd: nullableNumber,
      turns: nullableNumber,
      result: z.string().nullable(),
      errors: z.array(z.string()),
    })
    .optional(),
  cost_total_usd: z.number().default(0),
  tokens_total: z.number().default(0),
  changes: z
    .looseObject({ files: z.number(), additions: z.number(), deletions: z.number() })
    .optional(),
  limit_hit: z
    .looseObject({ limit: z.string(), used: nullableNumber, allowed: nullableNumber })
    .optional(),
  pending_approval: z.string().optional(),
  test_command: z.array(z.string()).optional(),
  delivery: z
    .looseObject({ pending_approval: z.string(), mode: z.string().nullable(), summary: z.string() })
    .optional(),
  delivered: z
    .looseObject({ mode: z.string().nullable(), summary: z.string(), at: z.string() })
    .optional(),
  test_run: z
    .looseObject({
      command: z.array(z.string()),
      outcome: z.string(),
      exit_code: nullableNumber,
      duration_ms: z.number(),
      finished_at: z.string(),
      error: z.string().optional(),
    })
    .optional(),
});
export type JobView = z.output<typeof jobViewSchema>;

export const jobLogEntrySchema = z.looseObject({ kind: z.string(), at: z.string() });
export type JobLogEntryView = z.output<typeof jobLogEntrySchema>;

export const changedFileSchema = z.looseObject({
  path: z.string(),
  status: z.string(),
  from: z.string().optional(),
  additions: nullableNumber,
  deletions: nullableNumber,
});
export const sandboxDiffSchema = z.looseObject({
  files: z.array(changedFileSchema),
  patch: z.string(),
  truncated: z.boolean(),
});
export type SandboxDiffView = z.output<typeof sandboxDiffSchema>;

export const providerSchema = z.looseObject({ id: z.string(), label: z.string() });
export const deliveryModeSchema = z.looseObject({ id: z.string(), label: z.string() });
export type DeliveryModeView = z.output<typeof deliveryModeSchema>;
export type SandboxProviderView = z.output<typeof providerSchema>;

const labelSchema = z.object({ singular: z.string(), plural: z.string() });
export type Vocabulary = Record<string, { singular: string; plural: string }>;

export interface NewJobInput {
  title: string;
  instructions: string;
  provider: string;
  target?: string;
  model?: string;
  budget?: {
    max_wall_ms?: number;
    max_cost_usd?: number;
    max_tokens?: number;
    max_files_changed?: number;
  };
  /** Program and arguments. Empty: no tests for this job. Absent: the workspace default. */
  test_command?: string[];
}

export type JobAction = "cancel" | "resume" | "discard" | "reject";

/** A daemon call failed. `code` is the daemon's error code, or `network` / `malformed`. */
export class DaemonError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(`daemon request failed: ${status} ${code}`);
    this.name = "DaemonError";
    this.status = status;
    this.code = code;
  }
}

export interface DaemonClientOptions {
  /** Origin of the daemon, for example `http://127.0.0.1:47821`. Empty for same origin. */
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
}

/** Typed access to the daemon API. Every response is checked before use. */
export class DaemonClient {
  readonly #base: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(opts: DaemonClientOptions) {
    this.#base = opts.baseUrl.replace(/\/+$/, "");
    this.#token = opts.token;
    this.#fetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  async health(): Promise<{ ok: boolean; version: string; paused: boolean }> {
    return this.#call(
      "GET",
      "/api/health",
      z.object({ ok: z.boolean(), version: z.string(), paused: z.boolean() }),
    );
  }

  async workspaces(): Promise<WorkspaceSummary[]> {
    const r = await this.#call(
      "GET",
      "/api/workspaces",
      z.object({ workspaces: z.array(workspaceSummarySchema) }),
    );
    return r.workspaces;
  }

  async approvals(workspaceId: string): Promise<PendingActionView[]> {
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/approvals`,
      z.object({ pending: z.array(pendingActionSchema) }),
    );
    return r.pending;
  }

  async approve(workspaceId: string, pendingId: string, note?: string): Promise<void> {
    await this.#call(
      "POST",
      `${ws(workspaceId)}/approvals/${encodeURIComponent(pendingId)}/approve`,
      z.object({ approval: z.looseObject({ id: z.string() }) }),
      note === undefined ? {} : { note },
    );
  }

  async reject(workspaceId: string, pendingId: string, note?: string): Promise<void> {
    await this.#call(
      "POST",
      `${ws(workspaceId)}/approvals/${encodeURIComponent(pendingId)}/reject`,
      z.object({ rejection: z.looseObject({ reason: z.string() }) }),
      note === undefined ? {} : { note },
    );
  }

  async audit(
    workspaceId: string,
    filter: { action?: string; limit?: number } = {},
  ): Promise<{ entries: AuditEntryView[]; total: number; skipped: number }> {
    const query = new URLSearchParams();
    if (filter.action) query.set("action", filter.action);
    if (filter.limit !== undefined) query.set("limit", String(filter.limit));
    const qs = query.size > 0 ? `?${query.toString()}` : "";
    return this.#call(
      "GET",
      `${ws(workspaceId)}/audit${qs}`,
      z.object({ entries: z.array(auditEntrySchema), total: z.number(), skipped: z.number() }),
    );
  }

  async packs(workspaceId: string): Promise<PackStatusView[]> {
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/packs`,
      z.object({ packs: z.array(packStatusSchema) }),
    );
    return r.packs;
  }

  async panels(workspaceId: string): Promise<PanelView[]> {
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/panels`,
      z.object({ panels: z.array(panelSchema) }),
    );
    return r.panels;
  }

  async vocabulary(workspaceId: string): Promise<Vocabulary> {
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/vocabulary`,
      z.object({ vocabulary: z.record(z.string(), labelSchema) }),
    );
    return r.vocabulary;
  }

  async sandboxProviders(workspaceId: string): Promise<SandboxProviderView[]> {
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/sandbox-providers`,
      z.object({ providers: z.array(providerSchema) }),
    );
    return r.providers;
  }

  /** The workspace's default post-run test command; null when it has none. */
  async jobDefaults(workspaceId: string): Promise<{ test_command: string[] | null }> {
    return this.#call(
      "GET",
      `${ws(workspaceId)}/job-defaults`,
      z.object({ test_command: z.array(z.string()).nullable() }),
    );
  }

  /** Newest first. */
  async jobs(workspaceId: string): Promise<JobView[]> {
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/jobs`,
      z.object({ jobs: z.array(jobViewSchema) }),
    );
    return r.jobs;
  }

  async job(workspaceId: string, jobId: string): Promise<JobView> {
    const r = await this.#call("GET", job(workspaceId, jobId), z.object({ job: jobViewSchema }));
    return r.job;
  }

  async createJob(workspaceId: string, input: NewJobInput): Promise<JobView> {
    const r = await this.#call(
      "POST",
      `${ws(workspaceId)}/jobs`,
      z.object({ job: jobViewSchema }),
      input,
    );
    return r.job;
  }

  async jobLog(
    workspaceId: string,
    jobId: string,
    limit = 1000,
  ): Promise<{ entries: JobLogEntryView[]; total: number }> {
    return this.#call(
      "GET",
      `${job(workspaceId, jobId)}/log?limit=${limit}`,
      z.object({ entries: z.array(jobLogEntrySchema), total: z.number() }),
    );
  }

  /** Null when the job has no sandbox. Fails with `job_running` while its agent runs. */
  async jobDiff(workspaceId: string, jobId: string): Promise<SandboxDiffView | null> {
    const r = await this.#call(
      "GET",
      `${job(workspaceId, jobId)}/diff`,
      z.object({ diff: sandboxDiffSchema.nullable() }),
    );
    return r.diff;
  }

  async jobAction(workspaceId: string, jobId: string, action: JobAction): Promise<JobView> {
    const r = await this.#call(
      "POST",
      `${job(workspaceId, jobId)}/${action}`,
      z.object({ job: jobViewSchema }),
      {},
    );
    return r.job;
  }

  /** Ways the job's work can be delivered once approved. Empty: approving only marks it approved. */
  async jobDeliveryModes(workspaceId: string, jobId: string): Promise<DeliveryModeView[]> {
    const r = await this.#call(
      "GET",
      `${job(workspaceId, jobId)}/delivery-modes`,
      z.object({ modes: z.array(deliveryModeSchema) }),
    );
    return r.modes;
  }

  /** Puts an approve request in Approvals. Nothing is delivered until the owner approves it there. */
  async approveJob(
    workspaceId: string,
    jobId: string,
    mode?: string,
  ): Promise<{ job: JobView; pending_id: string }> {
    return this.#call(
      "POST",
      `${job(workspaceId, jobId)}/approve`,
      z.object({ job: jobViewSchema, pending_id: z.string() }),
      mode === undefined ? {} : { mode },
    );
  }

  async requestChanges(workspaceId: string, jobId: string, feedback: string): Promise<JobView> {
    const r = await this.#call(
      "POST",
      `${job(workspaceId, jobId)}/request-changes`,
      z.object({ job: jobViewSchema }),
      { feedback },
    );
    return r.job;
  }

  async automation(): Promise<boolean> {
    return (await this.#call("GET", "/api/automation", z.object({ paused: z.boolean() }))).paused;
  }

  async setPaused(paused: boolean): Promise<boolean> {
    const path = paused ? "/api/automation/pause" : "/api/automation/resume";
    return (await this.#call("POST", path, z.object({ paused: z.boolean() }))).paused;
  }

  async #call<S extends z.ZodType>(
    method: "GET" | "POST",
    path: string,
    schema: S,
    body?: unknown,
  ): Promise<z.output<S>> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.#token}` };
    const init: RequestInit = { method, headers, credentials: "omit", cache: "no-store" };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}${path}`, init);
    } catch {
      throw new DaemonError(0, "network");
    }
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok) {
      const code = (json as { error?: unknown } | null)?.error;
      throw new DaemonError(res.status, typeof code === "string" ? code : "error");
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new DaemonError(res.status, "malformed");
    return parsed.data;
  }
}

function ws(id: string): string {
  return `/api/workspaces/${encodeURIComponent(id)}`;
}

function job(workspaceId: string, jobId: string): string {
  return `${ws(workspaceId)}/jobs/${encodeURIComponent(jobId)}`;
}
