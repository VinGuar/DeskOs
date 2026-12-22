import {
  AiDisabledError,
  DeliveryRefusedError,
  IllegalTransitionError,
  type Job,
  JobBusyError,
  NoSuchJobError,
  WorkspaceMismatchError,
} from "@deskos/core";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { commandSchema, OWNER, type WorkspaceRuntime } from "./workspace-runtime.ts";

/** Biggest patch the review screen gets. Larger diffs come back truncated. */
export const MAX_REVIEW_PATCH_BYTES = 1024 * 1024;

const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;

const budgetBody = z
  .object({
    max_wall_ms: z
      .number()
      .int()
      .positive()
      .max(24 * 60 * 60 * 1000)
      .optional(),
    max_cost_usd: z.number().positive().max(1000).optional(),
    max_tokens: z.number().int().positive().optional(),
    max_files_changed: z.number().int().positive().optional(),
  })
  .strict();

export const createJobBody = z
  .object({
    title: z.string().trim().min(1).max(200),
    instructions: z.string().trim().min(1).max(20_000),
    provider: z.string().min(1).max(100),
    target: z.string().trim().min(1).max(1000).optional(),
    model: z.string().trim().min(1).max(100).optional(),
    budget: budgetBody.optional(),
    /** Replaces the workspace's test command for this job. Empty: run no tests. */
    test_command: z.union([z.tuple([]), commandSchema]).optional(),
  })
  .strict();

const feedbackBody = z.object({ feedback: z.string().trim().min(1).max(20_000) }).strict();
const sayBody = z.object({ text: z.string().trim().min(1).max(20_000) }).strict();
const approveBody = z.object({ mode: z.string().min(1).max(100).optional() }).strict();
const emptyBody = z.object({}).strict();
const logQuery = z.object({ limit: z.coerce.number().int().min(1).max(5000).default(1000) });

type ReadBody = <S extends z.ZodType>(
  c: Context,
  schema: S,
) => Promise<{ ok: true; value: z.output<S> } | { ok: false; error: string }>;

type WithWorkspace = (
  c: Context,
  fn: (w: WorkspaceRuntime) => Response | Promise<Response>,
) => Promise<Response>;

/**
 * Queue and review routes (F1, M2-T04) under `/api/workspaces/:ws/jobs`.
 * Every action is the owner's, from the UI. Approve only asks: it puts a
 * request in Approvals, and the work is delivered once the owner approves it
 * there, through the gate (M2-T06, F1 AC4).
 */
export function registerJobRoutes(
  api: Hono,
  withWorkspace: WithWorkspace,
  readBody: ReadBody,
): void {
  api.get("/workspaces/:ws/sandbox-providers", (c) =>
    withWorkspace(c, (w) => c.json({ providers: w.sandboxProviders() })),
  );

  api.get("/workspaces/:ws/job-defaults", (c) =>
    withWorkspace(c, (w) => c.json({ test_command: w.config.jobs.test_command ?? null })),
  );

  api.get("/workspaces/:ws/jobs", (c) =>
    withWorkspace(c, async (w) => {
      const jobs = await w.jobQueue.list();
      return c.json({ jobs: jobs.reverse() });
    }),
  );

  api.post("/workspaces/:ws/jobs", (c) =>
    withWorkspace(c, async (w) => {
      const body = await readBody(c, createJobBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      const { title, instructions, provider, target, model, budget, test_command } = body.value;
      if (!w.sandboxProviders().some((p) => p.id === provider)) {
        return c.json({ error: "unknown_provider" }, 400);
      }
      let job: Job;
      try {
        job = await w.jobQueue.create(
          {
            title,
            instructions,
            provider,
            source: "user",
            ...(target === undefined ? {} : { target }),
            ...(model === undefined ? {} : { model }),
            ...(budget === undefined ? {} : { budget }),
            ...(test_command === undefined ? {} : { test_command: [...test_command] }),
          },
          OWNER,
        );
      } catch (err) {
        if (err instanceof AiDisabledError) {
          return c.json({ error: "ai_disabled", detail: err.message }, 409);
        }
        throw err;
      }
      return c.json({ job }, 201);
    }),
  );

  api.get("/workspaces/:ws/jobs/:id", (c) =>
    withJob(c, withWorkspace, async (w, id) => {
      const job = await w.jobQueue.get(id);
      if (!job) return c.json({ error: "unknown_job" }, 404);
      return c.json({ job });
    }),
  );

  api.get("/workspaces/:ws/jobs/:id/log", (c) =>
    withJob(c, withWorkspace, async (w, id) => {
      const q = logQuery.safeParse(c.req.query());
      if (!q.success) return c.json({ error: "bad_request", detail: q.error.message }, 400);
      if (!(await w.jobQueue.get(id))) return c.json({ error: "unknown_job" }, 404);
      const entries = await w.jobQueue.log(id);
      return c.json({ entries: entries.slice(-q.data.limit), total: entries.length });
    }),
  );

  api.get("/workspaces/:ws/jobs/:id/diff", (c) =>
    withJob(c, withWorkspace, async (w, id) =>
      c.json({ diff: await w.jobQueue.diff(id, { maxPatchBytes: MAX_REVIEW_PATCH_BYTES }) }),
    ),
  );

  const action = (name: string, run: (w: WorkspaceRuntime, id: string) => Promise<void>) => {
    api.post(`/workspaces/:ws/jobs/:id/${name}`, (c) =>
      withJob(c, withWorkspace, async (w, id) => {
        const body = await readBody(c, emptyBody);
        if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
        await run(w, id);
        return c.json({ job: await w.jobQueue.get(id) });
      }),
    );
  };
  action("cancel", (w, id) => w.jobQueue.cancel(id, OWNER));
  action("resume", (w, id) => w.jobQueue.resume(id, OWNER));
  action("discard", (w, id) => w.jobQueue.discard(id, OWNER));
  action("reject", (w, id) => w.jobQueue.reject(id, OWNER));

  api.get("/workspaces/:ws/jobs/:id/delivery-modes", (c) =>
    withJob(c, withWorkspace, async (w, id) =>
      c.json({ modes: await w.jobQueue.deliveryModes(id) }),
    ),
  );

  api.post("/workspaces/:ws/jobs/:id/approve", (c) =>
    withJob(c, withWorkspace, async (w, id) => {
      const body = await readBody(c, approveBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      const opts = body.value.mode === undefined ? {} : { mode: body.value.mode };
      const pending = await w.jobQueue.approve(id, opts, OWNER);
      return c.json({ job: await w.jobQueue.get(id), pending_id: pending.id }, 202);
    }),
  );

  api.post("/workspaces/:ws/jobs/:id/request-changes", (c) =>
    withJob(c, withWorkspace, async (w, id) => {
      const body = await readBody(c, feedbackBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      await w.jobQueue.requestChanges(id, body.value.feedback, OWNER);
      return c.json({ job: await w.jobQueue.get(id) });
    }),
  );

  // The job chat: talk to the agent. In review it sends it back; while it works, the message waits.
  api.post("/workspaces/:ws/jobs/:id/say", (c) =>
    withJob(c, withWorkspace, async (w, id) => {
      const body = await readBody(c, sayBody);
      if (!body.ok) return c.json({ error: "bad_request", detail: body.error }, 400);
      const result = await w.jobQueue.say(id, body.value.text, OWNER);
      return c.json({ result, job: await w.jobQueue.get(id) });
    }),
  );
}

/** Checks the id, then maps job errors to statuses. */
async function withJob(
  c: Context,
  withWorkspace: WithWorkspace,
  fn: (w: WorkspaceRuntime, id: string) => Promise<Response>,
): Promise<Response> {
  return withWorkspace(c, async (w) => {
    const id = c.req.param("id") ?? "";
    if (!JOB_ID.test(id)) return c.json({ error: "unknown_job" }, 404);
    try {
      return await fn(w, id);
    } catch (err) {
      // A record copied in from another workspace is not this workspace's job.
      if (err instanceof NoSuchJobError || err instanceof WorkspaceMismatchError) {
        return c.json({ error: "unknown_job" }, 404);
      }
      if (err instanceof IllegalTransitionError) {
        return c.json({ error: "illegal_transition", from: err.from, to: err.to }, 409);
      }
      if (err instanceof JobBusyError) return c.json({ error: "job_running" }, 409);
      if (err instanceof AiDisabledError) {
        return c.json({ error: "ai_disabled", detail: err.message }, 409);
      }
      if (err instanceof DeliveryRefusedError) {
        return c.json({ error: "cannot_approve", detail: err.message }, 409);
      }
      throw err;
    }
  });
}
