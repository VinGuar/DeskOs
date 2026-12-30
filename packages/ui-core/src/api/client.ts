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
  /** Why approving it would send nothing now. */
  blocked: z.string().nullish(),
});
export type PendingActionView = z.output<typeof pendingActionSchema>;

/** An approved action that did not clearly go through. */
export const unsentActionSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  summary: z.string().optional(),
  updated_at: z.string(),
  action: z.looseObject({ type: z.string(), target: z.string() }),
  state: z.enum(["failed", "uncertain"]),
  reason: z.string(),
});
export type UnsentActionView = z.output<typeof unsentActionSchema>;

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
  /** A request made because of the delivery. */
  follow_up: z
    .looseObject({
      request: z.string().nullable(),
      title: z.string().optional(),
      result: z
        .looseObject({
          kind: z.string(),
          reason: z.string().optional(),
          url: z.string().optional(),
        })
        .optional(),
    })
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
export const deliveryModeSchema = z.looseObject({
  id: z.string(),
  label: z.string(),
  /** What follows once it is delivered, as a sentence. */
  next: z.string().optional(),
});
export type DeliveryModeView = z.output<typeof deliveryModeSchema>;
export type SandboxProviderView = z.output<typeof providerSchema>;

export const chatStatusSchema = z.looseObject({
  enabled: z.boolean(),
  reason: z.string().nullable(),
  to: z.string(),
  model: z.string().nullable(),
});
export type ChatStatusView = z.output<typeof chatStatusSchema>;

export const chatSourceRefSchema = z.looseObject({
  ref: z.string().optional(),
  kind: z.string(),
  id: z.string(),
  title: z.string().optional(),
});
export type ChatSourceRefView = z.output<typeof chatSourceRefSchema>;

export const chatProposalSchema = z.looseObject({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  body: z.string(),
  due: z.string().optional(),
  priority: z.string().optional(),
  target: chatSourceRefSchema.optional(),
  status: z.string(),
  decided_at: z.string().optional(),
  result: z.looseObject({ ref: z.string(), view: z.string() }).optional(),
});
export type ChatProposalView = z.output<typeof chatProposalSchema>;

export const chatMessageSchema = z.looseObject({
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  at: z.string(),
  status: z.string().default("complete"),
  error: z.string().optional(),
  as_job: z.boolean().optional(),
  sent: z
    .looseObject({
      to: z.string(),
      model: z.string(),
      history: z.number(),
      sources: z.array(chatSourceRefSchema).default([]),
      redacted: z.number().optional(),
    })
    .optional(),
  citations: z.array(chatSourceRefSchema).optional(),
  model: z.string().nullable().optional(),
  cost_usd: z.number().nullable().optional(),
  proposals: z.array(chatProposalSchema).optional(),
});
export type ChatMessageView = z.output<typeof chatMessageSchema>;

export const conversationSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  messages: z.array(chatMessageSchema),
});
export type ConversationView = z.output<typeof conversationSchema>;

export const conversationSummarySchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  messages: z.number(),
});
export type ConversationSummaryView = z.output<typeof conversationSummarySchema>;

/** Where a citation or an accepted proposal leads: a UI view and what to open there. */
export const sourceTargetSchema = z.looseObject({
  kind: z.string(),
  id: z.string(),
  title: z.string(),
  view: z.string(),
});
export type SourceTargetView = z.output<typeof sourceTargetSchema>;

export const noteViewSchema = z.looseObject({
  path: z.string(),
  id: z.string().optional(),
  type: z.string().optional(),
  title: z.string(),
  fields: z.record(z.string(), z.unknown()),
  body: z.string(),
  truncated: z.boolean(),
});
export type NoteView = z.output<typeof noteViewSchema>;

/** Something a connector brought in, as Ask was sent it. All of it came from outside. */
export const syncedItemViewSchema = z.looseObject({
  id: z.string(),
  kind: z.string(),
  connector: z.string(),
  provider: z.string(),
  title: z.string(),
  text: z.string(),
  link: z.string().optional(),
  occurred_at: z.string().optional(),
});
export type SyncedItemView = z.output<typeof syncedItemViewSchema>;

/** A synced item something in triage rests on. Opens like a citation of an item. */
export const triageEvidenceSchema = z.looseObject({
  id: z.string(),
  provider: z.string(),
  title: z.string(),
  link: z.string().optional(),
});
export type TriageEvidenceView = z.output<typeof triageEvidenceSchema>;

/** One matter in one place. All that is written in it came from outside. */
const triageMatterSchema = z.looseObject({
  id: z.string(),
  /** Stays the same while a conversation goes on; `id` does not. */
  thread: z.string(),
  title: z.string(),
  sender: z.looseObject({ name: z.string() }).optional(),
  at: z.string().optional(),
  ask: z.string().optional(),
  /** A date or a moment, and the sender's words it was read from. */
  deadline: z.string().optional(),
  due: z.string().optional(),
  evidence: z.array(triageEvidenceSchema),
});
export type TriageMatterView = z.output<typeof triageMatterSchema>;

export const triageReasonSchema = z.looseObject({
  code: z.string(),
  points: z.number(),
  /** Id of the one in `also` it speaks of. Without it: the item itself. */
  item: z.string().optional(),
  signal: z.string().optional(),
  text: z.string().optional(),
});
export type TriageReasonView = z.output<typeof triageReasonSchema>;

/** Something a model is writing for the owner, and why the last one asked for is not there. */
export const aiRunSchema = z.looseObject({
  running: z.boolean(),
  problem: z.looseObject({ reason: z.string(), message: z.string().optional() }).nullable(),
});
export type AiRunView = z.output<typeof aiRunSchema>;

/** Written by a model, from messages that all still wait. Untrusted text. */
export const triageSuggestionSchema = z.looseObject({
  /** `sources`: ids of the evidence it follows from. */
  ask: z.looseObject({ text: z.string(), sources: z.array(z.string()) }),
  /** Text to start from. Nothing sends it. */
  reply: z.string().nullable(),
  /** The model wrote a reply, and it did not pass the checks. */
  reply_dropped: z.boolean(),
  model: z.string(),
  generated_at: z.string(),
});
export type TriageSuggestionView = z.output<typeof triageSuggestionSchema>;

/** Something that waits on the owner (F4), ranked by the daemon. */
export const triageItemSchema = triageMatterSchema.extend({
  priority: z.string(),
  /** Where the rules have it, when the owner put it where it is. */
  by_rules: z.string().optional(),
  reasons: z.array(triageReasonSchema),
  /** The same matter in other places. */
  also: z.array(triageMatterSchema).optional(),
  /** Whether its connector drafts replies to it. */
  can_reply: z.boolean().optional(),
  /** The reply that waits in Approvals, by id. */
  reply_request: z.string().nullable().optional(),
  /** Both only once the owner asked for one. */
  suggestion: triageSuggestionSchema.optional(),
  suggestion_run: aiRunSchema.optional(),
});
export type TriageItemView = z.output<typeof triageItemSchema>;

export const workItemViewSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  path: z.string(),
  due: z.string().optional(),
  priority: z.string().optional(),
  /** Id of the mode chosen for it. There may be no such mode any more. */
  mode: z.string().optional(),
});
export type WorkItemView = z.output<typeof workItemViewSchema>;

/** Something known about a work item. Gathered from outside: untrusted text. */
export const briefFactSchema = z.looseObject({
  provider: z.string(),
  label: z.string(),
  value: z.string(),
  /** Opens like a citation. */
  source: z.looseObject({ kind: z.string(), id: z.string() }).optional(),
  observed_at: z.string().optional(),
  occurs_at: z.string().optional(),
});
export type BriefFactView = z.output<typeof briefFactSchema>;

/** Written by a model, from facts that are all still there. Untrusted text. */
export const briefSummarySchema = z.looseObject({
  model: z.string(),
  generated_at: z.string(),
  /** `because`: the facts a sentence cites. One can be the work item itself. */
  claims: z.array(z.looseObject({ text: z.string(), because: z.array(briefFactSchema) })),
});
export type BriefSummaryView = z.output<typeof briefSummarySchema>;

/** Where the owner left off with a work item (F3). */
export const briefSchema = z.looseObject({
  work_item: workItemViewSchema,
  /** When the facts last changed. Null: nothing was gathered yet. */
  captured_at: z.string().nullable(),
  last: briefFactSchema.nullable(),
  state: z.array(briefFactSchema),
  blocking: z.array(briefFactSchema),
  next: z.looseObject({ text: z.string(), because: briefFactSchema }).nullable(),
  /** Null: none was made, or nothing of it holds any more. */
  summary: briefSummarySchema.nullable(),
});
export type BriefView = z.output<typeof briefSchema>;

const zoneViewSchema = z.union([
  z.string(),
  z.looseObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
]);
export type ZoneView = z.output<typeof zoneViewSchema>;

/** A mode as the daemon stores it (F2). The daemon validates; this only checks the shape. */
export const modeSchema = z.looseObject({
  id: z.string(),
  name: z.string().optional(),
  layout: z.array(
    z.looseObject({
      monitor: z.number(),
      zone: zoneViewSchema,
      open: z.array(z.record(z.string(), z.unknown())),
    }),
  ),
  hotkey: z.string().optional(),
});
export type ModeView = z.output<typeof modeSchema>;

export const hotkeyStateSchema = z.looseObject({
  status: z.enum(["bound", "unsupported", "conflict", "failed"]),
  message: z.string().optional(),
});
export type HotkeyStateView = z.output<typeof hotkeyStateSchema>;

export const modeEntrySchema = z.looseObject({
  mode: modeSchema,
  source: z.enum(["config", "saved"]),
  hotkey: hotkeyStateSchema.nullable(),
});
export type ModeEntryView = z.output<typeof modeEntrySchema>;

export const deskSchema = z.looseObject({
  platform: z.string(),
  capabilities: z.record(z.string(), z.boolean()),
});
export type DeskView = z.output<typeof deskSchema>;

export const activationSchema = z.looseObject({
  modeId: z.string(),
  status: z.enum(["opened", "partial", "unsupported", "failed"]),
  message: z.string(),
  notes: z.array(z.string()),
  items: z.array(
    z.looseObject({
      entry: z.number(),
      monitor: z.number(),
      zone: z.string(),
      target: z.string(),
      status: z.enum(["opened", "unsupported", "failed"]),
      message: z.string().optional(),
    }),
  ),
});
export type ActivationView = z.output<typeof activationSchema>;

export const captureSchema = z.union([
  z.looseObject({
    status: z.literal("ok"),
    mode: modeSchema,
    captured: z.number(),
    skipped: z.number(),
  }),
  z.looseObject({
    status: z.enum(["unsupported", "failed", "empty"]),
    message: z.string(),
  }),
]);
export type CaptureView = z.output<typeof captureSchema>;

/** The owner's changes to a proposal before accepting it. `null` clears a field. */
export interface ProposalEditsInput {
  title?: string;
  body?: string;
  due?: string | null;
  priority?: string | null;
}

export interface ProposalOutcomeView {
  proposal: ChatProposalView;
  /** Job proposals: the new job form, filled in. */
  prefill?: { title: string; instructions: string } | undefined;
}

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

/** Where a connector's sync stands. Messages can quote the source: untrusted text. */
export const syncStatusSchema = z.looseObject({
  /** Null: it is not read by itself. */
  every_minutes: z.number().nullable(),
  /** When the source is asked next. */
  next_at: z.string().nullable(),
  running: z.boolean(),
  last_ok_at: z.string().nullable(),
  /** The source had more when the last sync ended. */
  more: z.boolean(),
  error: z
    .looseObject({
      kind: z.enum(["unauthorized", "rate_limited", "error"]),
      message: z.string(),
      at: z.string(),
      retry_at: z.string(),
    })
    .nullable(),
  /** How many items are stored. */
  items: z.number(),
});
export type SyncStatusView = z.output<typeof syncStatusSchema>;

/** One configured connector, as far as the shell uses it. */
export const connectorViewSchema = z.looseObject({
  id: z.string(),
  kind: z.string(),
  provider: z.string(),
  /** What the owner calls it. */
  label: z.string(),
  /** How it is connected: `none` when there is nothing to do. */
  auth: z.string(),
  /** Something that connects it is stored: a token, an address, a sign-in, or values. */
  has_secret: z.boolean(),
  /** For a browser sign-in: whether the client secret is stored. Null: it takes none. */
  has_client_secret: z.boolean().nullable(),
  /** What its server needs, and which of it is stored. Null: it connects another way. */
  values: z.array(z.object({ name: z.string(), is_set: z.boolean() })).nullable(),
  /** What it can be used for now. */
  effective: z.array(z.string()),
  health: z.looseObject({
    status: z.string(),
    message: z.string().optional(),
    checked_at: z.string().nullable().optional(),
  }),
  config: z.looseObject({ enabled: z.boolean() }),
  sync: syncStatusSchema,
});
export type ConnectorView = z.output<typeof connectorViewSchema>;

/** How a connector is, asked right after what connects it changed. */
const checkedSchema = z.object({
  connector: connectorViewSchema.pick({ id: true, health: true, config: true }),
});
export type CheckedConnectorView = z.output<typeof checkedSchema>["connector"];

/** A browser sign-in that was started. Only a web page: the shell opens the address in a tab. */
const startedSignInSchema = z.object({
  attempt: z.number(),
  url: z.string().regex(/^https:\/\//),
});
export type StartedSignInView = z.output<typeof startedSignInSchema>;

const signInStatusSchema = checkedSchema.extend({
  sign_in: z.looseObject({
    /** Another number than the one started: that one is over. */
    attempt: z.number(),
    state: z.enum(["none", "waiting", "done", "failed"]),
    detail: z.string().nullable(),
  }),
});
export type SignInStatusView = z.output<typeof signInStatusSchema>;

/** A connector in the config that could not be used, and why. */
export const connectorProblemSchema = z.looseObject({
  id: z.string(),
  kind: z.string(),
  provider: z.string(),
  problem: z.string(),
});
export type ConnectorProblemView = z.output<typeof connectorProblemSchema>;

/** The beginning of something the owner pasted. All of it but the id and `pasted_at` is untrusted. */
export const pasteViewSchema = z.looseObject({
  id: z.string(),
  pasted_at: z.string(),
  occurred_at: z.string().optional(),
  from: z.string().optional(),
  subject: z.string().optional(),
  channel: z.string().optional(),
  snippet: z.string(),
});
export type PasteView = z.output<typeof pasteViewSchema>;

export interface PasteInputView {
  text: string;
  from?: string;
  /** When it was sent, with a time zone. */
  at?: string;
  /** Email only. */
  subject?: string;
  /** Chat only. */
  channel?: string;
}

/** A daemon call failed. `code` is the daemon's error code, or `network` / `malformed`. */
export class DaemonError extends Error {
  readonly status: number;
  readonly code: string;
  /** The daemon's explanation, when it gave one. */
  readonly detail: string | undefined;
  constructor(status: number, code: string, detail?: string) {
    super(`daemon request failed: ${status} ${code}`);
    this.name = "DaemonError";
    this.status = status;
    this.code = code;
    this.detail = detail;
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

  async approvals(
    workspaceId: string,
  ): Promise<{ pending: PendingActionView[]; unsent: UnsentActionView[] }> {
    return this.#call(
      "GET",
      `${ws(workspaceId)}/approvals`,
      z.object({
        pending: z.array(pendingActionSchema),
        unsent: z.array(unsentActionSchema).default([]),
      }),
    );
  }

  async dismissUnsent(workspaceId: string, id: string): Promise<void> {
    await this.#call(
      "DELETE",
      `${ws(workspaceId)}/approvals/unsent/${encodeURIComponent(id)}`,
      z.object({ dismissed: z.literal(true) }),
    );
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

  /** `syncs: false` leaves out what the regular syncs read. */
  async audit(
    workspaceId: string,
    filter: { action?: string; limit?: number; syncs?: boolean } = {},
  ): Promise<{ entries: AuditEntryView[]; total: number; skipped: number }> {
    const query = new URLSearchParams();
    if (filter.action) query.set("action", filter.action);
    if (filter.limit !== undefined) query.set("limit", String(filter.limit));
    if (filter.syncs === false) query.set("syncs", "0");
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

  /** The job chat: in review it sends the agent back; while it works, the message waits for it. */
  async sayToJob(
    workspaceId: string,
    jobId: string,
    text: string,
  ): Promise<{ result: "sent" | "queued"; job: JobView }> {
    return this.#call(
      "POST",
      `${job(workspaceId, jobId)}/say`,
      z.object({ result: z.enum(["sent", "queued"]), job: jobViewSchema }),
      { text },
    );
  }

  async chatStatus(workspaceId: string): Promise<ChatStatusView> {
    return this.#call("GET", `${ws(workspaceId)}/chat`, chatStatusSchema);
  }

  /** Newest first. */
  async chats(workspaceId: string): Promise<ConversationSummaryView[]> {
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/chats`,
      z.object({ conversations: z.array(conversationSummarySchema) }),
    );
    return r.conversations;
  }

  async chat(
    workspaceId: string,
    id: string,
  ): Promise<{ conversation: ConversationView; answering: boolean }> {
    return this.#call(
      "GET",
      chat(workspaceId, id),
      z.object({ conversation: conversationSchema, answering: z.boolean() }),
    );
  }

  /** Starts an answer. It streams as `chat.delta` events and ends with `chat.message`. */
  async ask(
    workspaceId: string,
    question: string,
    conversationId?: string,
    opts: { asJob?: boolean } = {},
  ): Promise<{ conversation_id: string; question: ChatMessageView; answer_id: string }> {
    const path =
      conversationId === undefined
        ? `${ws(workspaceId)}/chats`
        : `${chat(workspaceId, conversationId)}/messages`;
    return this.#call(
      "POST",
      path,
      z.object({ conversation_id: z.string(), question: chatMessageSchema, answer_id: z.string() }),
      opts.asJob === true ? { question, as_job: true } : { question },
    );
  }

  async cancelChat(workspaceId: string, id: string): Promise<boolean> {
    const r = await this.#call(
      "POST",
      `${chat(workspaceId, id)}/cancel`,
      z.object({ cancelled: z.boolean() }),
      {},
    );
    return r.cancelled;
  }

  async deleteChat(workspaceId: string, id: string): Promise<void> {
    await this.#call("DELETE", chat(workspaceId, id), z.object({ deleted: z.literal(true) }));
  }

  /** The owner's click on a proposal. A job proposal with `start` queues the job; without it, only the filled-in fields come back. */
  async acceptProposal(
    workspaceId: string,
    id: string,
    messageId: string,
    proposalId: string,
    edits?: ProposalEditsInput,
    opts: { start?: boolean } = {},
  ): Promise<ProposalOutcomeView> {
    return this.#call(
      "POST",
      `${proposal(workspaceId, id, messageId, proposalId)}/accept`,
      z.object({
        proposal: chatProposalSchema,
        prefill: z.object({ title: z.string(), instructions: z.string() }).optional(),
      }),
      {
        ...(edits === undefined || Object.keys(edits).length === 0 ? {} : { edits }),
        ...(opts.start === true ? { start: true } : {}),
      },
    );
  }

  async dismissProposal(
    workspaceId: string,
    id: string,
    messageId: string,
    proposalId: string,
  ): Promise<ChatProposalView> {
    const r = await this.#call(
      "POST",
      `${proposal(workspaceId, id, messageId, proposalId)}/dismiss`,
      z.object({ proposal: chatProposalSchema }),
      {},
    );
    return r.proposal;
  }

  /** Where a cited source opens. Fails with `unknown_source` once it is gone. */
  async chatSource(workspaceId: string, kind: string, id: string): Promise<SourceTargetView> {
    const query = new URLSearchParams({ kind, id });
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/chat/source?${query.toString()}`,
      z.object({ target: sourceTargetSchema }),
    );
    return r.target;
  }

  /** A connector's item a citation names. Fails with `unknown_source` once it is gone. */
  async chatItem(workspaceId: string, id: string): Promise<SyncedItemView> {
    const query = new URLSearchParams({ id });
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/chat/item?${query.toString()}`,
      z.object({ item: syncedItemViewSchema }),
    );
    return r.item;
  }

  /** One vault note, read only, by its path or its entity id. */
  async note(workspaceId: string, by: { path: string } | { id: string }): Promise<NoteView> {
    const query = new URLSearchParams("path" in by ? { path: by.path } : { id: by.id });
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/notes/one?${query.toString()}`,
      z.object({ note: noteViewSchema }),
    );
    return r.note;
  }

  /** What waits on the owner, the most pressing first. `total` can be more than what came. */
  async triage(workspaceId: string): Promise<{ items: TriageItemView[]; total: number }> {
    return this.#call(
      "GET",
      `${ws(workspaceId)}/triage`,
      z.object({ items: z.array(triageItemSchema), total: z.number() }),
    );
  }

  /** Puts what waits where the owner says. Null: back to where the rules have it. */
  async setTriagePriority(
    workspaceId: string,
    item: { thread: string; id: string },
    priority: string | null,
  ): Promise<void> {
    await this.#call(
      "PUT",
      `${ws(workspaceId)}/triage/priority`,
      z.object({ priority: z.string().nullable() }),
      { thread: item.thread, item: item.id, priority },
    );
  }

  /** Resolves once it has begun: `triage.changed` tells when it ended. */
  async startTriageSuggestion(
    workspaceId: string,
    item: { thread: string; id: string },
  ): Promise<void> {
    await this.#call(
      "POST",
      `${ws(workspaceId)}/triage/suggestion`,
      z.object({ started: z.boolean() }),
      { thread: item.thread, item: item.id },
    );
  }

  /** Fine when none is being made any more. */
  async stopTriageSuggestion(
    workspaceId: string,
    item: { thread: string; id: string },
  ): Promise<void> {
    await this.#call(
      "POST",
      `${ws(workspaceId)}/triage/suggestion/cancel`,
      z.object({ cancelled: z.boolean() }),
      { thread: item.thread, item: item.id },
    );
  }

  /** Puts a reply in Approvals, which sends it once approved there. Gives the request's id. */
  async replyToTriage(
    workspaceId: string,
    item: { thread: string; id: string },
    text: string,
  ): Promise<string> {
    const r = await this.#call(
      "POST",
      `${ws(workspaceId)}/triage/reply`,
      z.object({ request: z.string() }),
      { thread: item.thread, item: item.id, text },
    );
    return r.request;
  }

  /** Work items, unfinished first. `total` can be more than what came. */
  async workItems(workspaceId: string): Promise<{ items: WorkItemView[]; total: number }> {
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/work-items`,
      z.object({ work_items: z.array(workItemViewSchema), total: z.number() }),
    );
    return { items: r.work_items, total: r.total };
  }

  /** Fails with `unknown_work_item` once it is gone. */
  async workItemBrief(
    workspaceId: string,
    id: string,
  ): Promise<{ brief: BriefView; summaryRun: AiRunView }> {
    const query = new URLSearchParams({ id });
    const r = await this.#call(
      "GET",
      `${ws(workspaceId)}/work-items/brief?${query.toString()}`,
      z.object({ brief: briefSchema, summary_run: aiRunSchema }),
    );
    return { brief: r.brief, summaryRun: r.summary_run };
  }

  /** Resolves once it has begun: `work_item.changed` tells when it ended. */
  async startSummary(workspaceId: string, id: string): Promise<void> {
    await this.#call(
      "POST",
      `${ws(workspaceId)}/work-items/summary`,
      z.object({ started: z.boolean() }),
      { id },
    );
  }

  /** Fine when none is being made any more. */
  async stopSummary(workspaceId: string, id: string): Promise<void> {
    await this.#call(
      "POST",
      `${ws(workspaceId)}/work-items/summary/cancel`,
      z.object({ cancelled: z.boolean() }),
      { id },
    );
  }

  /** Which mode "restore" opens for a work item. Null: none in particular. */
  async setWorkItemMode(workspaceId: string, id: string, mode: string | null): Promise<void> {
    await this.#call(
      "PUT",
      `${ws(workspaceId)}/work-items/mode`,
      z.object({ mode: z.string().nullable() }),
      { id, mode },
    );
  }

  async modes(workspaceId: string): Promise<{ modes: ModeEntryView[]; desk: DeskView }> {
    return this.#call(
      "GET",
      `${ws(workspaceId)}/modes`,
      z.object({ modes: z.array(modeEntrySchema), desk: deskSchema }),
    );
  }

  /** Creates a mode, or replaces the saved mode `replaces` (which may rename it). */
  async saveMode(workspaceId: string, mode: unknown, replaces?: string): Promise<ModeView> {
    const r = await this.#call(
      "POST",
      `${ws(workspaceId)}/modes`,
      z.object({ mode: modeSchema }),
      replaces === undefined ? { mode } : { mode, replaces },
    );
    return r.mode;
  }

  async reorderModes(workspaceId: string, ids: string[]): Promise<ModeView[]> {
    const r = await this.#call(
      "PUT",
      `${ws(workspaceId)}/modes/order`,
      z.object({ modes: z.array(modeSchema) }),
      { ids },
    );
    return r.modes;
  }

  async deleteMode(workspaceId: string, id: string): Promise<void> {
    await this.#call("DELETE", mode(workspaceId, id), z.object({ deleted: z.string() }));
  }

  async activateMode(workspaceId: string, id: string): Promise<ActivationView> {
    const r = await this.#call(
      "POST",
      `${mode(workspaceId, id)}/activate`,
      z.object({ result: activationSchema }),
      {},
    );
    return r.result;
  }

  /** A draft from the open windows. Nothing is saved. */
  async captureMode(workspaceId: string, id: string, name?: string): Promise<CaptureView> {
    const r = await this.#call(
      "POST",
      `${ws(workspaceId)}/modes/capture`,
      z.object({ capture: captureSchema }),
      name === undefined ? { id } : { id, name },
    );
    return r.capture;
  }

  async connectors(
    workspaceId: string,
  ): Promise<{ connectors: ConnectorView[]; problems: ConnectorProblemView[] }> {
    return this.#call(
      "GET",
      `${ws(workspaceId)}/connectors`,
      z.object({
        connectors: z.array(connectorViewSchema),
        problems: z.array(connectorProblemSchema),
      }),
    );
  }

  /** Starts a sync. A `scheduler.run.*` event says when it ended. */
  async syncConnector(workspaceId: string, connectorId: string): Promise<void> {
    await this.#call(
      "POST",
      `${connector(workspaceId, connectorId)}/sync`,
      z.object({ started: z.literal(true) }),
      {},
    );
  }

  /**
   * Stores a token or a secret address, or removes it with null and with it what the connector
   * brought in. Answers how the connector is then. The daemon never sends the secret back.
   */
  async setConnectorToken(
    workspaceId: string,
    connectorId: string,
    token: string | null,
  ): Promise<CheckedConnectorView> {
    const path = `${connector(workspaceId, connectorId)}/token`;
    const r =
      token === null
        ? await this.#call("DELETE", path, checkedSchema)
        : await this.#call("PUT", path, checkedSchema, { token });
    return r.connector;
  }

  /**
   * Stores values for the connector's server, only those given, or removes them all with null and
   * with them what the connector brought in.
   */
  async setServerValues(
    workspaceId: string,
    connectorId: string,
    env: Readonly<Record<string, string>> | null,
  ): Promise<CheckedConnectorView> {
    const path = `${connector(workspaceId, connectorId)}/env`;
    const r =
      env === null
        ? await this.#call("DELETE", path, checkedSchema)
        : await this.#call("PUT", path, checkedSchema, { env });
    return r.connector;
  }

  async setClientSecret(workspaceId: string, connectorId: string, secret: string): Promise<void> {
    const path = `${connector(workspaceId, connectorId)}/client-secret`;
    await this.#call("PUT", path, z.unknown(), { client_secret: secret });
  }

  /** Starts a browser sign-in. It ends one that is still open. */
  async startSignIn(workspaceId: string, connectorId: string): Promise<StartedSignInView> {
    const path = `${connector(workspaceId, connectorId)}/sign-in`;
    return this.#call("POST", path, startedSignInSchema, {});
  }

  async signInStatus(workspaceId: string, connectorId: string): Promise<SignInStatusView> {
    const path = `${connector(workspaceId, connectorId)}/sign-in`;
    return this.#call("GET", path, signInStatusSchema);
  }

  /** Deletes the sign-in, the client secret, and what came in. Answers a line for the owner. */
  async signOutConnector(workspaceId: string, connectorId: string): Promise<string> {
    const path = `${connector(workspaceId, connectorId)}/sign-in`;
    return (await this.#call("DELETE", path, z.object({ detail: z.string() }))).detail;
  }

  /** What the owner pasted into this connector, the latest first. */
  async pastes(workspaceId: string, connectorId: string): Promise<PasteView[]> {
    const r = await this.#call(
      "GET",
      pastes(workspaceId, connectorId),
      z.object({ pastes: z.array(pasteViewSchema) }),
    );
    return r.pastes;
  }

  /** `is_new` is false when the same was pasted before. */
  async addPaste(
    workspaceId: string,
    connectorId: string,
    input: PasteInputView,
  ): Promise<{ paste: PasteView; is_new: boolean }> {
    return this.#call(
      "POST",
      pastes(workspaceId, connectorId),
      z.object({ paste: pasteViewSchema, is_new: z.boolean() }),
      input,
    );
  }

  async deletePaste(workspaceId: string, connectorId: string, pasteId: string): Promise<void> {
    await this.#call(
      "DELETE",
      `${pastes(workspaceId, connectorId)}/${encodeURIComponent(pasteId)}`,
      z.object({ removed: z.literal(true) }),
    );
  }

  async automation(): Promise<boolean> {
    return (await this.#call("GET", "/api/automation", z.object({ paused: z.boolean() }))).paused;
  }

  async setPaused(paused: boolean): Promise<boolean> {
    const path = paused ? "/api/automation/pause" : "/api/automation/resume";
    return (await this.#call("POST", path, z.object({ paused: z.boolean() }))).paused;
  }

  async #call<S extends z.ZodType>(
    method: "GET" | "POST" | "PUT" | "DELETE",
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
      const body = json as { error?: unknown; detail?: unknown } | null;
      throw new DaemonError(
        res.status,
        typeof body?.error === "string" ? body.error : "error",
        typeof body?.detail === "string" ? body.detail.slice(0, 2000) : undefined,
      );
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new DaemonError(res.status, "malformed");
    return parsed.data;
  }
}

function ws(id: string): string {
  return `/api/workspaces/${encodeURIComponent(id)}`;
}

function mode(workspaceId: string, id: string): string {
  return `${ws(workspaceId)}/modes/${encodeURIComponent(id)}`;
}

function connector(workspaceId: string, id: string): string {
  return `${ws(workspaceId)}/connectors/${encodeURIComponent(id)}`;
}

function pastes(workspaceId: string, connectorId: string): string {
  return `${connector(workspaceId, connectorId)}/pastes`;
}

function job(workspaceId: string, jobId: string): string {
  return `${ws(workspaceId)}/jobs/${encodeURIComponent(jobId)}`;
}

function chat(workspaceId: string, id: string): string {
  return `${ws(workspaceId)}/chats/${encodeURIComponent(id)}`;
}

function proposal(workspaceId: string, id: string, messageId: string, proposalId: string): string {
  return `${chat(workspaceId, id)}/messages/${encodeURIComponent(messageId)}/proposals/${encodeURIComponent(proposalId)}`;
}
