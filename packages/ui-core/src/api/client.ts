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
