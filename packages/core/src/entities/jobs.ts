import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.ts";
import { JsonStore } from "../storage/json-store.ts";
import { KeyedLock } from "../util/keyed-lock.ts";

/** Fields every operational record carries (SPEC 4.7). */
export const operationalShape = {
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  workspace_id: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
  updated_at: z.iso.datetime({ offset: true }),
  /** Who or what created it: "user", "capture", a feature id, a connector id. */
  source: z.string().min(1),
};

/** F1 states plus `interrupted` (daemon died mid-run). Allowed transitions live in the job runner. */
export const JOB_STATES = [
  "queued",
  "starting",
  "running",
  "needs_input",
  "review",
  "approved",
  "rejected",
  "failed",
  "cancelled",
  "interrupted",
] as const;
export type JobState = (typeof JOB_STATES)[number];

/** Limits a job can hit (F1). `max_turns` comes from the agent CLI, not the job's budget. */
export const JOB_LIMITS = [
  "max_wall_ms",
  "max_cost_usd",
  "max_tokens",
  "max_files_changed",
  "max_turns",
] as const;
export type JobLimit = (typeof JOB_LIMITS)[number];

export const jobBudgetSchema = z.object({
  max_wall_ms: z.number().int().positive().optional(),
  max_cost_usd: z.number().positive().optional(),
  max_tokens: z.number().int().positive().optional(),
  max_files_changed: z.number().int().positive().optional(),
});

/** Where a job works. DeskOS tracks only the provider and path; the provider owns the contents. */
export const sandboxRecordSchema = z.object({
  provider: z.string().min(1),
  path: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
  /** Provider details, for example the base it was created from. */
  meta: z.record(z.string(), z.string()).optional(),
});

export const jobSchema = z.looseObject({
  ...operationalShape,
  title: z.string().min(1),
  instructions: z.string(),
  state: z.enum(JOB_STATES).default("queued"),
  work_item: z.string().min(1).optional(),
  /** Pack-defined target, for example a folder. Meaningful only to the sandbox provider. */
  target: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  budget: jobBudgetSchema.default({}),
  sandbox: sandboxRecordSchema.optional(),
  error: z.string().optional(),
  /** Extension id of the sandbox provider, for example `core.scratch`. */
  provider: z.string().min(1).optional(),
  /** Agent session to resume on the next run. */
  session_id: z.string().min(1).optional(),
  /** Prompt for the next run, when it is not the instructions (continue, request changes). */
  next_prompt: z.string().optional(),
  /** What the owner said while the agent worked; given to it when the current run ends. */
  pending_messages: z.array(z.string().min(1).max(20_000)).max(20).optional(),
  /** Summary of the most recent agent run. */
  last_run: z
    .object({
      outcome: z.string(),
      finished_at: z.iso.datetime({ offset: true }),
      cost_usd: z.number().nullable(),
      turns: z.number().nullable(),
      result: z.string().nullable(),
      errors: z.array(z.string()),
    })
    .optional(),
  cost_total_usd: z.number().nonnegative().default(0),
  /** Input plus output tokens over every run, as the agent reported them. */
  tokens_total: z.number().int().nonnegative().default(0),
  /** Files changed in the sandbox at the end of the last run. */
  changes: z
    .object({ files: z.number().int(), additions: z.number().int(), deletions: z.number().int() })
    .optional(),
  /**
   * Program and arguments to run in the sandbox after each successful agent
   * run, instead of the workspace default. Empty: run no tests. Only the
   * owner can set it (JobManager.create).
   */
  test_command: z
    .array(z.string().max(4096))
    .max(64)
    .refine((argv) => argv.length === 0 || (argv[0] ?? "").length > 0, "program name is empty")
    .optional(),
  /** Result of the most recent post-run test command. Its output is in the job log. */
  test_run: z
    .object({
      command: z.array(z.string()),
      outcome: z.enum(["passed", "failed", "timed_out", "error"]),
      exit_code: z.number().int().nullable(),
      duration_ms: z.number().nonnegative(),
      finished_at: z.iso.datetime({ offset: true }),
      error: z.string().optional(),
    })
    .optional(),
  /** A limit was hit; waiting for the owner to allow more. */
  limit_hit: z
    .object({
      limit: z.enum(JOB_LIMITS),
      used: z.number().nullable(),
      allowed: z.number().nullable(),
    })
    .optional(),
  /** Pending approval request for continuing past a limit. */
  pending_approval: z.string().optional(),
  /** Approve asked for (F1 review): the request in Approvals and exactly what it would deliver. */
  delivery: z
    .object({
      pending_approval: z.string(),
      /** Provider's delivery mode; null when the provider delivers nothing (the job is just approved). */
      mode: z.string().nullable(),
      params: z.record(z.string(), z.string()),
      summary: z.string(),
    })
    .optional(),
  /** What approving did. */
  delivered: z
    .object({
      mode: z.string().nullable(),
      summary: z.string(),
      at: z.iso.datetime({ offset: true }),
      meta: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  /** What was asked of the owner because of the delivery, so it is asked only once. */
  follow_up: z
    .object({
      /** The request in Approvals. Null: it could not be made; `error` says why. */
      request: z.string().nullable(),
      at: z.iso.datetime({ offset: true }),
      /** What was asked, as the owner reads it in Approvals. */
      title: z.string().optional(),
      /** How it ended. Absent while it waits. */
      result: z
        .object({
          /** `failed`: nothing was sent. `uncertain`: it may have been. */
          kind: z.enum(["sent", "rejected", "expired", "failed", "uncertain"]),
          at: z.iso.datetime({ offset: true }),
          reason: z.string().optional(),
          /** Where the result can be seen. */
          url: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});
export type Job = z.output<typeof jobSchema>;

export interface CreateJobInput {
  title: string;
  instructions: string;
  source: string;
  work_item?: string;
  target?: string;
  model?: string;
  budget?: z.input<typeof jobBudgetSchema>;
  provider?: string;
  test_command?: string[];
}

/** Fields to change. `undefined` clears an optional field. */
export type JobPatch = {
  [K in keyof Omit<Job, "id" | "workspace_id" | "created_at" | "updated_at">]?: Job[K] | undefined;
};

export class WorkspaceMismatchError extends Error {
  constructor(id: string, expected: string, actual: string) {
    super(`record ${id} belongs to workspace ${actual}, not ${expected}`);
    this.name = "WorkspaceMismatchError";
  }
}

/** Jobs for one workspace, one JSON file each under `<workspace>/.deskos/jobs/`. */
export class JobRepository {
  readonly workspaceId: string;
  readonly #store: JsonStore<typeof jobSchema>;
  readonly #clock: Clock;
  readonly #newId: () => string;
  readonly #lock = new KeyedLock();

  constructor(opts: {
    internalDir: string;
    workspaceId: string;
    clock?: Clock;
    newId?: () => string;
  }) {
    this.workspaceId = opts.workspaceId;
    this.#clock = opts.clock ?? systemClock;
    this.#store = new JsonStore(path.join(opts.internalDir, "jobs"), jobSchema, {
      clock: this.#clock,
    });
    this.#newId = opts.newId ?? randomUUID;
  }

  async create(input: CreateJobInput): Promise<Job> {
    const now = this.#now();
    const id = this.#newId();
    return this.#store.put(id, {
      ...input,
      id,
      workspace_id: this.workspaceId,
      created_at: now,
      updated_at: now,
    });
  }

  /** Undefined if absent. Throws WorkspaceMismatchError if the file belongs to another workspace. */
  async get(id: string): Promise<Job | undefined> {
    const job = await this.#store.get(id);
    if (job && job.workspace_id !== this.workspaceId) {
      throw new WorkspaceMismatchError(id, this.workspaceId, job.workspace_id);
    }
    return job;
  }

  /** Read, patch, write, one at a time per job so concurrent updates never lose a write. */
  update(id: string, patch: JobPatch): Promise<Job> {
    return this.#serialized(id, async () => {
      const current = await this.get(id);
      if (!current) throw new Error(`no such job: ${id}`);
      for (const fixed of ["id", "workspace_id", "created_at"] as const) {
        if (fixed in patch) throw new Error(`${fixed} cannot change`);
      }
      return this.#store.put(id, { ...current, ...patch, updated_at: this.#now() });
    });
  }

  /**
   * Oldest first. A record that cannot be read (corrupt, another workspace's)
   * throws, unless `onInvalid` is given: then it is reported and skipped.
   */
  async list(
    filter: { state?: JobState } = {},
    onInvalid?: (id: string, err: unknown) => void,
  ): Promise<Job[]> {
    const jobs: Job[] = [];
    for (const id of await this.#store.ids()) {
      let job: Job | undefined;
      try {
        job = await this.get(id);
      } catch (err) {
        if (!onInvalid) throw err;
        onInvalid(id, err);
        continue;
      }
      if (job && (filter.state === undefined || job.state === filter.state)) jobs.push(job);
    }
    return jobs.sort((a, b) =>
      a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0,
    );
  }

  remove(id: string): Promise<boolean> {
    return this.#serialized(id, () => this.#store.delete(id));
  }

  #now(): string {
    return new Date(this.#clock.now()).toISOString();
  }

  #serialized<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return this.#lock.run(id, fn);
  }
}
