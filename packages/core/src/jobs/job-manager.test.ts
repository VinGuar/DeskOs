import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  FAKE_CLAUDE_BIN,
  FakeClock,
  fakeClaudeScenarios,
  makeTempDir,
  prepareFakeClaude,
} from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgentEvent,
  type AgentRunner,
  type AgentRunRequest,
  ClaudeCodeRunner,
} from "../agents/agent-runner.ts";
import { AiDisabledError } from "../ai-switch.ts";
import { ApprovalGate } from "../approvals/approval-gate.ts";
import { AuditLog } from "../audit/audit-log.ts";
import type { Clock } from "../clock.ts";
import { type Job, JobRepository, type JobState } from "../entities/jobs.ts";
import { type BusEvent, EventBus } from "../events/bus.ts";
import { type SandboxProvider, ScratchSandboxProvider } from "../sandbox/sandbox.ts";
import { JsonlLog } from "../storage/jsonl-log.ts";
import {
  CONTINUE_PROMPT,
  DeliveryRefusedError,
  JobBusyError,
  JobManager,
  NoSuchJobError,
  raise,
} from "./job-manager.ts";
import {
  assertTransition,
  canTransition,
  FINAL_JOB_STATES,
  IllegalTransitionError,
  JOB_TRANSITIONS,
} from "./job-states.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const owner = { type: "user", id: "owner" } as const;
const at = "2026-01-01T00:00:00.000Z";

type Plan = AgentEvent[] | AsyncIterable<AgentEvent> | "hang" | "throw";
type Script = Plan | ((req: AgentRunRequest) => Plan);

/** Plays back events per call; "hang" waits for the abort signal. Records every request. */
class ScriptedRunner implements AgentRunner {
  readonly requests: AgentRunRequest[] = [];
  readonly #scripts: Script[];
  constructor(...scripts: Script[]) {
    this.#scripts = scripts;
  }
  run(req: AgentRunRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    this.requests.push(req);
    const s = this.#scripts[Math.min(this.requests.length - 1, this.#scripts.length - 1)] as Script;
    const plan = typeof s === "function" ? s(req) : s;
    return (async function* () {
      yield { kind: "started", at, session_id: "sess-1", model: null } as AgentEvent;
      if (plan === "throw") throw new Error("stream broke");
      if (plan === "hang") {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield finished("cancelled");
        return;
      }
      yield* plan;
    })();
  }
}

function finished(
  outcome: Extract<AgentEvent, { kind: "finished" }>["outcome"],
  extra: Partial<Extract<AgentEvent, { kind: "finished" }>> = {},
): AgentEvent {
  return {
    kind: "finished",
    at,
    outcome,
    subtype: null,
    session_id: "sess-1",
    cost_usd: 0.5,
    tokens: { input: 100, output: 50 },
    turns: 3,
    exit_code: 0,
    result: outcome === "success" ? "Done." : null,
    errors: outcome === "success" ? [] : [`ended: ${outcome}`],
    ...extra,
  };
}

const ok = [{ kind: "text", at, text: "Working" } as AgentEvent, finished("success")];

interface SetupOptions {
  destinations?: () => readonly string[];
  concurrency?: number;
  dir?: string;
  /** Clock for the approval gate only, to expire approvals on demand. */
  gateClock?: Clock;
  provider?: SandboxProvider;
  startPaused?: boolean;
  /** Called after each audit entry is written. */
  onAudit?: (action: string) => void;
  testCommand?: string[];
  testTimeoutMs?: number;
  testEnv?: Record<string, string | undefined>;
  /** The workspace AI switch; flip `on` during a test. Default on. */
  ai?: { on: boolean };
}

async function setup(runner: AgentRunner, opts: SetupOptions = {}) {
  let dir = opts.dir;
  if (!dir) {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    dir = t.dir;
  }
  const workspaceRoot = path.join(dir, "space");
  const internalDir = path.join(workspaceRoot, ".deskos");
  const bus = new EventBus();
  const states: string[] = [];
  const latest = new Map<string, string>();
  bus.subscribe("job.state", (e: BusEvent) => {
    const p = e.payload as { job_id: string; to: string };
    states.push(p.to);
    latest.set(p.job_id, p.to);
  });
  const logged: { job_id: string; entry: { kind: string; [k: string]: unknown } }[] = [];
  bus.subscribe("job.log", (e: BusEvent) => {
    logged.push(e.payload as (typeof logged)[number]);
  });
  const onAudit = opts.onAudit;
  class HookedAudit extends AuditLog {
    override async record(input: Parameters<AuditLog["record"]>[0]) {
      const entry = await super.record(input);
      onAudit?.(input.action);
      return entry;
    }
  }
  const audit = new HookedAudit({ internalDir, workspaceId: "w" });
  const approvals = new ApprovalGate({
    internalDir,
    workspaceId: "w",
    audit,
    ...(opts.gateClock ? { clock: opts.gateClock } : {}),
  });
  await approvals.start();
  cleanups.push(() => approvals.close());
  const inbox = approvals.claimInbox();
  const jobs = new JobRepository({ internalDir, workspaceId: "w" });
  const provider = opts.provider ?? new ScratchSandboxProvider();
  const errors: unknown[] = [];
  const manager = new JobManager({
    workspaceId: "w",
    internalDir,
    workspaceRoot,
    jobs,
    audit,
    approvals,
    runner,
    providers: (id) => (id === "core.scratch" ? provider : undefined),
    bus,
    ...(opts.concurrency ? { concurrency: opts.concurrency } : {}),
    allowedTools: ["Bash(npm test *)"],
    ...(opts.testCommand ? { testCommand: opts.testCommand } : {}),
    ...(opts.testTimeoutMs ? { testTimeoutMs: opts.testTimeoutMs } : {}),
    ...(opts.testEnv ? { testEnv: opts.testEnv } : {}),
    ...(opts.ai ? { aiEnabled: () => opts.ai?.on ?? true } : {}),
    ...(opts.destinations ? { destinations: opts.destinations } : {}),
    onError: (e) => errors.push(e),
  });
  await manager.start(opts.startPaused ? { paused: true } : {});
  cleanups.push(() => manager.close());
  const create = (title = "Tidy notes", budget = {}) =>
    manager.create(
      { title, instructions: `Do: ${title}`, source: "test", provider: "core.scratch", budget },
      owner,
    );
  // Waits on bus events, never by polling the record file: on Windows a read
  // that overlaps the atomic rename makes the write retry.
  const waitFor = async (id: string, state: JobState) => {
    for (let i = 0; i < 1000; i++) {
      if (latest.get(id) === state) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`job ${id} never reached ${state}; last seen ${latest.get(id)}`);
  };
  /** Parks after a limit, waits until the request is in the inbox, returns its id. */
  const parked = async (id: string) => {
    await waitFor(id, "needs_input");
    await manager.idle();
    for (let i = 0; i < 500; i++) {
      const pending = (await jobs.get(id))?.pending_approval;
      if (pending && inbox.list().some((p) => p.id === pending)) return pending;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`job ${id} never asked to continue`);
  };
  return {
    manager,
    jobs,
    audit,
    approvals,
    inbox,
    internalDir,
    workspaceRoot,
    states,
    logged,
    errors,
    create,
    waitFor,
    parked,
    dir,
  };
}

describe("job state table", () => {
  it("allows the F1 path and refuses everything else", () => {
    for (const [from, to] of [
      ["queued", "starting"],
      ["starting", "running"],
      ["starting", "needs_input"],
      ["running", "review"],
      ["running", "needs_input"],
      ["needs_input", "queued"],
      ["review", "approved"],
      ["review", "queued"],
      ["interrupted", "queued"],
    ] as const) {
      expect(canTransition(from, to)).toBe(true);
    }
    for (const [from, to] of [
      ["queued", "running"],
      ["review", "running"],
      ["approved", "queued"],
      ["failed", "queued"],
      ["cancelled", "queued"],
      ["needs_input", "running"],
      ["interrupted", "running"],
    ] as const) {
      expect(canTransition(from, to)).toBe(false);
      expect(() => assertTransition(from, to)).toThrow(IllegalTransitionError);
    }
    expect([...FINAL_JOB_STATES].sort()).toEqual(["approved", "cancelled", "failed", "rejected"]);
  });

  it("every non-final state can be cancelled and no state goes to itself", () => {
    for (const [from, targets] of Object.entries(JOB_TRANSITIONS)) {
      expect(targets).not.toContain(from);
      if (!FINAL_JOB_STATES.includes(from as JobState)) expect(targets).toContain("cancelled");
    }
  });

  it("names both states in the error", () => {
    const err = new IllegalTransitionError("failed", "queued");
    expect(err).toMatchObject({ from: "failed", to: "queued", name: "IllegalTransitionError" });
    expect(err.message).toMatch(/failed to queued/);
  });
});

describe("raise", () => {
  const job = (
    limit: NonNullable<Job["limit_hit"]>["limit"],
    used: number,
    budget: Job["budget"],
  ) => ({ budget, limit_hit: { limit, used, allowed: null } }) as Pick<Job, "budget" | "limit_hit">;

  it("doubles the limit that was hit and leaves the others alone", () => {
    expect(raise(job("max_wall_ms", 1000, { max_wall_ms: 1000, max_cost_usd: 1 }))).toEqual({
      max_wall_ms: 2000,
      max_cost_usd: 1,
    });
    expect(raise(job("max_files_changed", 12, { max_files_changed: 10 }))).toEqual({
      max_files_changed: 20,
    });
    expect(raise(job("max_tokens", 900, { max_tokens: 1000 }))).toEqual({ max_tokens: 2000 });
  });

  it("leaves at least the original allowance on top of what was used", () => {
    expect(raise(job("max_cost_usd", 5.5, { max_cost_usd: 2 }))).toEqual({ max_cost_usd: 7.5 });
    expect(raise(job("max_tokens", 5000, { max_tokens: 1000 }))).toEqual({ max_tokens: 6000 });
    expect(raise(job("max_files_changed", 50, { max_files_changed: 10 }))).toEqual({
      max_files_changed: 50,
    });
  });

  it("changes nothing for a turn limit, an unset limit, or no hit", () => {
    expect(raise(job("max_turns", 40, { max_cost_usd: 1 }))).toEqual({ max_cost_usd: 1 });
    expect(raise(job("max_cost_usd", 1, {}))).toEqual({});
    expect(raise({ budget: { max_tokens: 5 } })).toEqual({ max_tokens: 5 });
  });
});

describe("JobManager", () => {
  it("runs a job to review: sandbox, agent, log, session, audit, events", async () => {
    const runner = new ScriptedRunner(ok);
    const s = await setup(runner);
    const job = await s.create();
    await s.waitFor(job.id, "review");
    await s.manager.idle();
    const done = await s.jobs.get(job.id);
    expect(done).toMatchObject({
      state: "review",
      session_id: "sess-1",
      cost_total_usd: 0.5,
      tokens_total: 150,
      last_run: { outcome: "success", result: "Done.", turns: 3 },
      changes: { files: 0, additions: 0, deletions: 0 },
      sandbox: { provider: "scratch" },
    });
    expect(done?.sandbox?.path.startsWith(path.join(s.internalDir, "sandboxes"))).toBe(true);
    expect(runner.requests[0]).toMatchObject({
      cwd: done?.sandbox?.path,
      prompt: "Do: Tidy notes",
      allowedTools: ["Bash(npm test *)"],
    });
    expect(runner.requests[0]).not.toHaveProperty("maxBudgetUsd");
    expect(runner.requests[0]).not.toHaveProperty("resumeSessionId");
    expect((await s.manager.log(job.id)).map((e) => e.kind)).toEqual([
      "started",
      "text",
      "finished",
    ]);
    expect(s.states).toEqual(["starting", "running", "review"]);
    const actions = (await s.audit.read()).entries.map((e) => e.action);
    expect(actions).toEqual([
      "job.created",
      "job.transition",
      "job.transition",
      "agent.started",
      "agent.stopped",
      "sandbox.changes",
      "job.transition",
    ]);
    expect(await s.manager.list()).toHaveLength(1);
    expect((await s.manager.get(job.id))?.id).toBe(job.id);
    expect(s.errors).toEqual([]);
  });

  it("passes the job's model and wall limit to the runner", async () => {
    const runner = new ScriptedRunner(ok);
    const s = await setup(runner);
    const job = await s.manager.create({
      title: "x",
      instructions: "x",
      source: "t",
      provider: "core.scratch",
      model: "sonnet",
      budget: { max_wall_ms: 60_000 },
    });
    await s.waitFor(job.id, "review");
    expect(runner.requests[0]).toMatchObject({ model: "sonnet", timeoutMs: 60_000 });
  });

  it("runs at most the concurrency limit at once; the next starts when one ends", async () => {
    const runner = new ScriptedRunner("hang");
    const s = await setup(runner, { concurrency: 3 });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await s.create(`job ${i}`)).id);
    for (const id of ids.slice(0, 3)) await s.waitFor(id, "running");
    const states = async () => Promise.all(ids.map(async (id) => (await s.jobs.get(id))?.state));
    expect(await states()).toEqual(["running", "running", "running", "queued", "queued"]);
    await s.manager.cancel(ids[0] as string, owner);
    await s.waitFor(ids[3] as string, "running");
    expect((await states())[4]).toBe("queued");
    for (let i = 0; i < 100 && runner.requests.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(runner.requests).toHaveLength(4);
  });

  it("parallel jobs get separate sandboxes (AC1, scratch provider)", async () => {
    const runner = new ScriptedRunner(ok);
    const s = await setup(runner);
    const ids = await Promise.all([s.create("a"), s.create("b"), s.create("c")]);
    for (const j of ids) await s.waitFor(j.id, "review");
    const paths = await Promise.all(ids.map(async (j) => (await s.jobs.get(j.id))?.sandbox?.path));
    expect(new Set(paths).size).toBe(3);
  });

  it("rejects bad options", () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, ".deskos");
    const audit = new AuditLog({ internalDir, workspaceId: "w" });
    const base = {
      workspaceId: "w",
      internalDir,
      workspaceRoot: t.dir,
      jobs: new JobRepository({ internalDir, workspaceId: "w" }),
      audit,
      approvals: new ApprovalGate({ internalDir, workspaceId: "w", audit }),
      runner: new ScriptedRunner(ok),
      providers: () => undefined,
    };
    expect(() => new JobManager({ ...base, concurrency: 0 })).toThrow(/concurrency/);
    expect(() => new JobManager({ ...base, concurrency: 1.5 })).toThrow(/concurrency/);
    expect(
      () =>
        new JobManager({ ...base, jobs: new JobRepository({ internalDir, workspaceId: "other" }) }),
    ).toThrow(/this workspace/);
    const otherAudit = new AuditLog({ internalDir, workspaceId: "other" });
    expect(
      () =>
        new JobManager({
          ...base,
          approvals: new ApprovalGate({ internalDir, workspaceId: "other", audit: otherAudit }),
        }),
    ).toThrow(/another workspace/);
  });

  it("refuses work before start and after close", async () => {
    const s = await setup(new ScriptedRunner(ok));
    await expect(s.manager.start()).rejects.toThrow(/already started/);
    await s.manager.close();
    await expect(s.create()).rejects.toThrow(/closed/);
  });

  it("agent failure fails the job with the raw output kept in the log (AC6)", async () => {
    const runner = new ScriptedRunner([
      { kind: "malformed", at, line: "{not json", truncated: false },
      finished("crashed", { errors: ["agent exited with code 1 before reporting a result"] }),
    ]);
    const s = await setup(runner);
    const job = await s.create();
    await s.waitFor(job.id, "failed");
    expect((await s.jobs.get(job.id))?.error).toMatch(/before reporting a result/);
    expect(await s.manager.log(job.id)).toContainEqual(
      expect.objectContaining({ kind: "malformed", line: "{not json" }),
    );
  });

  it("a stream with no result fails the job instead of leaving it running", async () => {
    const s = await setup(new ScriptedRunner([{ kind: "text", at, text: "partial" }]));
    const job = await s.create();
    await s.waitFor(job.id, "failed");
    expect(await s.jobs.get(job.id)).toMatchObject({
      error: "agent ended without a result",
      last_run: { outcome: "crashed" },
    });
  });

  it("a runner that throws fails the job and logs why", async () => {
    const s = await setup(new ScriptedRunner("throw"));
    const job = await s.create();
    await s.waitFor(job.id, "failed");
    expect((await s.jobs.get(job.id))?.error).toBe("agent runner failed: stream broke");
    expect(await s.manager.log(job.id)).toContainEqual(
      expect.objectContaining({
        kind: "runner_error",
        message: "agent runner failed: stream broke",
      }),
    );
  });

  it("an unknown sandbox provider fails the job before any agent runs", async () => {
    const runner = new ScriptedRunner(ok);
    const s = await setup(runner);
    const job = await s.manager.create({
      title: "x",
      instructions: "x",
      source: "t",
      provider: "nope",
    });
    await s.waitFor(job.id, "failed");
    expect((await s.jobs.get(job.id))?.error).toMatch(/no sandbox provider nope/);
    expect(runner.requests).toEqual([]);
  });

  it("a sandbox that cannot be created fails the job", async () => {
    const scratch = new ScratchSandboxProvider();
    const provider: SandboxProvider = {
      label: "broken",
      create: async () => {
        throw new Error("disk full");
      },
      diff: (b, o) => scratch.diff(b, o),
      destroy: (b) => scratch.destroy(b),
    };
    const runner = new ScriptedRunner(ok);
    const s = await setup(runner, { provider });
    const job = await s.create();
    await s.waitFor(job.id, "failed");
    expect((await s.jobs.get(job.id))?.error).toBe("disk full");
    expect(runner.requests).toEqual([]);
  });

  it("a cost overrun parks the job and asks; approving raises the limit and resumes the session (AC3)", async () => {
    const runner = new ScriptedRunner([finished("max_budget", { cost_usd: 2 })], ok);
    const s = await setup(runner);
    const job = await s.create("Big refactor", { max_cost_usd: 2 });
    const pendingId = await s.parked(job.id);
    expect(runner.requests[0]?.maxBudgetUsd).toBe(2);
    expect(await s.jobs.get(job.id)).toMatchObject({
      state: "needs_input",
      limit_hit: { limit: "max_cost_usd", used: 2, allowed: 2 },
    });
    // It waits: nothing else runs until the owner decides.
    await new Promise((r) => setTimeout(r, 50));
    expect(runner.requests).toHaveLength(1);
    const [pending] = s.inbox.list();
    expect(pending).toMatchObject({
      id: pendingId,
      source: "jobs",
      action: { type: "job.continue", target: `job:${job.id}` },
    });
    expect(pending?.title).toMatch(/cost limit/);
    await s.inbox.approve(pendingId, { by: owner });
    await s.waitFor(job.id, "review");
    // The CLI budget is what is left of the job's total, not the whole limit again.
    expect(runner.requests[1]).toMatchObject({
      resumeSessionId: "sess-1",
      prompt: CONTINUE_PROMPT,
      maxBudgetUsd: 2,
    });
    const done = await s.jobs.get(job.id);
    expect(done?.budget.max_cost_usd).toBe(4);
    expect(done?.cost_total_usd).toBe(2.5);
    expect(done).not.toHaveProperty("pending_approval");
    expect(done).not.toHaveProperty("limit_hit");
    expect((await s.audit.read({ action: "act.executed" })).entries).toHaveLength(1);
  });

  it("rejecting the request moves the job to review with the work so far", async () => {
    const runner = new ScriptedRunner([finished("timed_out")]);
    const s = await setup(runner);
    const job = await s.create("Slow one", { max_wall_ms: 1000 });
    const pendingId = await s.parked(job.id);
    const hit = (await s.jobs.get(job.id))?.limit_hit;
    expect(hit).toMatchObject({ limit: "max_wall_ms", allowed: 1000 });
    expect(typeof hit?.used).toBe("number");
    await s.inbox.reject(pendingId, { by: owner });
    await s.waitFor(job.id, "review");
    expect(runner.requests).toHaveLength(1);
    expect((await s.jobs.get(job.id))?.budget.max_wall_ms).toBe(1000);
  });

  it("an expired request moves the job to review", async () => {
    const clock = new FakeClock(Date.parse("2026-01-01T00:00:00Z"));
    const s = await setup(new ScriptedRunner([finished("max_budget", { cost_usd: 1 })]), {
      gateClock: clock,
    });
    const job = await s.create("x", { max_cost_usd: 1 });
    await s.parked(job.id);
    clock.advance(8 * 24 * 60 * 60 * 1000);
    await s.approvals.sweep();
    await s.waitFor(job.id, "review");
  });

  it("too many changed files parks the finished job; approving accepts it into review", async () => {
    const runner = new ScriptedRunner((req) => {
      writeFileSync(path.join(req.cwd, "a.md"), "a");
      writeFileSync(path.join(req.cwd, "b.md"), "b");
      return ok;
    });
    const s = await setup(runner);
    const job = await s.create("Edits", { max_files_changed: 1 });
    const pendingId = await s.parked(job.id);
    expect(await s.jobs.get(job.id)).toMatchObject({
      limit_hit: { limit: "max_files_changed", used: 2, allowed: 1 },
      changes: { files: 2 },
    });
    expect(s.inbox.list()[0]?.summary).toMatch(/has finished/);
    await s.inbox.approve(pendingId, { by: owner });
    await s.waitFor(job.id, "review");
    // The agent was done; approving does not run it again.
    expect(runner.requests).toHaveLength(1);
    expect((await s.jobs.get(job.id))?.budget.max_files_changed).toBe(2);
  });

  it("a file limit it cannot check is not passed silently", async () => {
    const scratch = new ScratchSandboxProvider();
    const provider: SandboxProvider = {
      label: "no diff",
      create: (spec, signal) => scratch.create(spec, signal),
      diff: async () => {
        throw new Error("diff failed");
      },
      destroy: (b) => scratch.destroy(b),
    };
    const s = await setup(new ScriptedRunner(ok), { provider });
    const limited = await s.create("limited", { max_files_changed: 3 });
    await s.parked(limited.id);
    expect((await s.jobs.get(limited.id))?.limit_hit).toEqual({
      limit: "max_files_changed",
      used: null,
      allowed: 3,
    });
    // Without a file limit the job goes to review, with no change summary.
    const free = await s.create("free");
    await s.waitFor(free.id, "review");
    expect(await s.jobs.get(free.id)).not.toHaveProperty("changes");
    expect(s.errors.some((e) => String(e).includes("diff failed"))).toBe(true);
  });

  it("the owner can talk to the agent while it works; it goes on with the message (job chat)", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow = (async function* () {
      await gate;
      yield* ok;
    })();
    const runner = new ScriptedRunner(slow, ok);
    const s = await setup(runner);
    const job = await s.create();
    await s.waitFor(job.id, "running");
    expect(await s.manager.say(job.id, "Also add a test.", owner)).toBe("queued");
    expect(await s.manager.say(job.id, "And keep it short.", owner)).toBe("queued");
    expect((await s.jobs.get(job.id))?.pending_messages).toHaveLength(2);
    release();
    // Back to work with both messages, in the same session, then review.
    await expect.poll(() => runner.requests.length, { timeout: 10_000 }).toBe(2);
    await s.waitFor(job.id, "review");
    expect(runner.requests[1]).toMatchObject({
      prompt: "Also add a test.\n\nAnd keep it short.",
      resumeSessionId: "sess-1",
    });
    expect((await s.jobs.get(job.id))?.pending_messages).toBeUndefined();
    expect(s.logged.filter((l) => l.entry.kind === "feedback").map((l) => l.entry.queued)).toEqual([
      true,
      true,
    ]);
    // In review, a message sends the agent back at once.
    expect(await s.manager.say(job.id, "One more.", owner)).toBe("sent");
    await expect.poll(() => runner.requests.length, { timeout: 10_000 }).toBe(3);
    await s.waitFor(job.id, "review");
    await s.manager.reject(job.id, owner);
    await expect(s.manager.say(job.id, "hello", owner)).rejects.toBeInstanceOf(
      IllegalTransitionError,
    );
    await expect(s.manager.say(job.id, "  ", owner)).rejects.toThrow(/message/);
  });

  it("a turn limit parks the job", async () => {
    const s = await setup(new ScriptedRunner([finished("max_turns", { turns: 40 })]));
    const job = await s.create();
    await s.parked(job.id);
    expect((await s.jobs.get(job.id))?.limit_hit).toEqual({
      limit: "max_turns",
      used: 40,
      allowed: null,
    });
    expect(s.inbox.list()[0]?.title).toMatch(/turn limit/);
  });

  it("a spent budget asks before the next run starts, not after", async () => {
    const runner = new ScriptedRunner([finished("success", { cost_usd: 1 })], ok);
    const s = await setup(runner);
    const job = await s.create("x", { max_cost_usd: 1 });
    await s.waitFor(job.id, "review");
    await s.manager.requestChanges(job.id, "One more thing.", owner);
    const pendingId = await s.parked(job.id);
    expect(runner.requests).toHaveLength(1);
    expect((await s.jobs.get(job.id))?.limit_hit).toEqual({
      limit: "max_cost_usd",
      used: 1,
      allowed: 1,
    });
    await s.inbox.approve(pendingId, { by: owner });
    await s.waitFor(job.id, "review");
    expect(runner.requests[1]?.maxBudgetUsd).toBe(1);
  });

  it("a token limit is checked before each run (AC3)", async () => {
    const runner = new ScriptedRunner(
      [finished("success", { tokens: { input: 600, output: 500 } })],
      ok,
    );
    const s = await setup(runner);
    const job = await s.create("x", { max_tokens: 1000 });
    await s.waitFor(job.id, "review");
    expect((await s.jobs.get(job.id))?.tokens_total).toBe(1100);
    await s.manager.requestChanges(job.id, "Again.", owner);
    const pendingId = await s.parked(job.id);
    expect((await s.jobs.get(job.id))?.limit_hit).toEqual({
      limit: "max_tokens",
      used: 1100,
      allowed: 1000,
    });
    expect(s.inbox.list()[0]?.title).toMatch(/token limit/);
    await s.inbox.approve(pendingId, { by: owner });
    await s.waitFor(job.id, "review");
    expect(runner.requests).toHaveLength(2);
    expect((await s.jobs.get(job.id))?.budget.max_tokens).toBe(2100);
  });

  it("an approval given while the kill switch is on is used when it is lifted", async () => {
    const runner = new ScriptedRunner([finished("max_budget", { cost_usd: 1 })], ok);
    const s = await setup(runner);
    const job = await s.create("x", { max_cost_usd: 1 });
    const pendingId = await s.parked(job.id);
    s.approvals.pause();
    await s.manager.pause();
    await s.inbox.approve(pendingId, { by: owner });
    await new Promise((r) => setTimeout(r, 100));
    expect((await s.jobs.get(job.id))?.state).toBe("needs_input");
    expect((await s.audit.read({ action: "act.denied" })).entries).toHaveLength(1);
    s.approvals.resume();
    s.manager.unpause();
    await s.waitFor(job.id, "review");
    expect(runner.requests).toHaveLength(2);
  });

  it("an approval denied just as the kill switch lifts is still used", async () => {
    const runner = new ScriptedRunner([finished("max_budget", { cost_usd: 1 })], ok);
    let lift = () => {};
    const s = await setup(runner, {
      // Lifts the kill switch after the denial is recorded, before the job manager sees it.
      onAudit: (action) => {
        if (action === "act.denied") lift();
      },
    });
    lift = () => {
      s.approvals.resume();
      s.manager.unpause();
    };
    const job = await s.create("x", { max_cost_usd: 1 });
    const pendingId = await s.parked(job.id);
    s.approvals.pause();
    await s.inbox.approve(pendingId, { by: owner });
    await s.waitFor(job.id, "review");
    expect(runner.requests).toHaveLength(2);
  });

  it("an approval that expires while held by the kill switch moves the job to review", async () => {
    const clock = new FakeClock(Date.parse("2026-01-01T00:00:00Z"));
    const runner = new ScriptedRunner([finished("max_budget", { cost_usd: 1 })], ok);
    const s = await setup(runner, { gateClock: clock });
    const job = await s.create("x", { max_cost_usd: 1 });
    const pendingId = await s.parked(job.id);
    s.approvals.pause();
    await s.inbox.approve(pendingId, { by: owner });
    for (
      let i = 0;
      i < 100 && (await s.audit.read({ action: "act.denied" })).entries.length === 0;
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    clock.advance(60 * 60 * 1000);
    s.approvals.resume();
    s.manager.unpause();
    await s.waitFor(job.id, "review");
    expect((await s.jobs.get(job.id))?.error).toMatch(/could not be used/);
    expect(runner.requests).toHaveLength(1);
  });

  it("cancelling a parked job takes its request out of the inbox", async () => {
    const s = await setup(new ScriptedRunner([finished("max_budget", { cost_usd: 1 })]));
    const job = await s.create("x", { max_cost_usd: 1 });
    await s.parked(job.id);
    const box = (await s.jobs.get(job.id))?.sandbox?.path as string;
    await s.manager.cancel(job.id, owner);
    expect(s.inbox.list()).toEqual([]);
    expect(await s.jobs.get(job.id)).toMatchObject({ state: "cancelled" });
    expect(await s.jobs.get(job.id)).not.toHaveProperty("pending_approval");
    expect(existsSync(box)).toBe(false);
    expect((await s.audit.read({ action: "approval.cancelled" })).entries).toHaveLength(1);
    await expect(s.manager.cancel(job.id, owner)).rejects.toBeInstanceOf(IllegalTransitionError);
  });

  it("request changes resumes the same session with the feedback; reject destroys the sandbox", async () => {
    const runner = new ScriptedRunner(ok);
    const s = await setup(runner);
    const job = await s.create();
    await s.waitFor(job.id, "review");
    await s.manager.requestChanges(job.id, "Also update the index.", owner);
    await s.waitFor(job.id, "review");
    await s.manager.idle();
    expect(runner.requests[1]).toMatchObject({
      prompt: "Also update the index.",
      resumeSessionId: "sess-1",
    });
    const box = (await s.jobs.get(job.id))?.sandbox?.path as string;
    expect(existsSync(box)).toBe(true);
    await s.manager.reject(job.id, owner);
    expect(await s.jobs.get(job.id)).toMatchObject({ state: "rejected" });
    expect((await s.jobs.get(job.id))?.sandbox).toBeUndefined();
    expect(existsSync(box)).toBe(false);
    expect((await s.audit.read({ action: "sandbox.destroyed" })).entries).toHaveLength(1);
    await expect(s.manager.requestChanges(job.id, "more")).rejects.toBeInstanceOf(
      IllegalTransitionError,
    );
    await expect(s.manager.requestChanges(job.id, "  ")).rejects.toThrow(/feedback/);
  });

  it("tells listeners about every log entry in order, with the owner's feedback as its own turn", async () => {
    const runner = new ScriptedRunner(ok, ok);
    const s = await setup(runner, { testCommand: [process.execPath, "-e", "process.exit(0)"] });
    const job = await s.create();
    await s.waitFor(job.id, "review");
    await s.manager.idle();
    await s.manager.requestChanges(job.id, "Also update the index.", owner);
    await s.waitFor(job.id, "review");
    await s.manager.idle();
    const kinds = s.logged.map((l) => l.entry.kind);
    expect(kinds).toEqual([
      "started",
      "text",
      "finished",
      "test_started",
      "test_finished",
      "feedback",
      "started",
      "text",
      "finished",
      "test_started",
      "test_finished",
    ]);
    expect(s.logged.every((l) => l.job_id === job.id)).toBe(true);
    expect(s.logged[5]?.entry).toMatchObject({ kind: "feedback", text: "Also update the index." });
    // The events carry exactly what the log holds.
    expect(s.logged.map((l) => l.entry)).toEqual(await s.manager.log(job.id));
  });

  it("the kill switch interrupts running agents and starts nothing new until unpaused", async () => {
    const runner = new ScriptedRunner("hang", ok);
    const s = await setup(runner);
    const a = await s.create("first");
    await s.waitFor(a.id, "running");
    await s.manager.pause();
    expect(s.manager.paused).toBe(true);
    expect(await s.jobs.get(a.id)).toMatchObject({
      state: "interrupted",
      error: "stopped by the kill switch or shutdown",
    });
    const b = await s.create("second");
    await new Promise((r) => setTimeout(r, 100));
    expect((await s.jobs.get(b.id))?.state).toBe("queued");
    s.manager.unpause();
    await s.waitFor(b.id, "review");
    expect((await s.jobs.get(a.id))?.state).toBe("interrupted");
  });

  it("a manager started paused leaves queued jobs alone", async () => {
    const runner = new ScriptedRunner(ok);
    const s = await setup(runner, { startPaused: true });
    const job = await s.create();
    await new Promise((r) => setTimeout(r, 100));
    expect(runner.requests).toEqual([]);
    s.manager.unpause();
    await s.waitFor(job.id, "review");
  });

  it("closing interrupts a running job; a new manager offers resume (AC2)", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const s = await setup(new ScriptedRunner("hang"), { dir: t.dir });
    const job = await s.create();
    await s.waitFor(job.id, "running");
    await s.manager.close();
    s.approvals.close();
    expect((await s.jobs.get(job.id))?.state).toBe("interrupted");
    const runner = new ScriptedRunner(ok);
    const restarted = await setup(runner, { dir: t.dir });
    await restarted.manager.resume(job.id, owner);
    await restarted.waitFor(job.id, "review");
    expect(runner.requests[0]).toMatchObject({
      resumeSessionId: "sess-1",
      prompt: CONTINUE_PROMPT,
    });
  });

  it("a crash leaves running and starting records; the next start marks them interrupted (AC2)", async () => {
    // What a killed daemon leaves on disk: records still say running or
    // starting, a sandbox, a partial log. The real kill test is below.
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, "space", ".deskos");
    const jobs = new JobRepository({ internalDir, workspaceId: "w" });
    const scratch = new ScratchSandboxProvider();
    const running = await jobs.create({
      title: "r",
      instructions: "r",
      source: "t",
      provider: "core.scratch",
    });
    const box = await scratch.create(
      {
        jobId: running.id,
        workspaceId: "w",
        target: undefined,
        root: path.join(internalDir, "sandboxes"),
        allowedRoots: [path.join(t.dir, "space")],
      },
      new AbortController().signal,
    );
    await jobs.update(running.id, { state: "running", session_id: "sess-9", sandbox: box });
    const starting = await jobs.create({
      title: "s",
      instructions: "s",
      source: "t",
      provider: "core.scratch",
    });
    await jobs.update(starting.id, { state: "starting" });
    mkdirSync(path.join(internalDir, "job-logs"), { recursive: true });
    const log = new JsonlLog(
      path.join(internalDir, "job-logs", `${running.id}.jsonl`),
      (await import("zod")).z.looseObject({ kind: (await import("zod")).z.string() }),
    );
    await log.append({ kind: "started", at, session_id: "sess-9", model: null });

    const runner = new ScriptedRunner(ok);
    const s = await setup(runner, { dir: t.dir });
    for (const id of [running.id, starting.id]) {
      expect(await s.jobs.get(id)).toMatchObject({
        state: "interrupted",
        error: "DeskOS stopped while this job was running",
      });
    }
    expect(await s.manager.log(running.id)).toEqual([
      expect.objectContaining({ kind: "started", session_id: "sess-9" }),
    ]);
    expect(runner.requests).toEqual([]);
    await s.manager.resume(running.id, owner);
    await s.waitFor(running.id, "review");
    expect(runner.requests[0]).toMatchObject({
      cwd: box.path,
      resumeSessionId: "sess-9",
      prompt: CONTINUE_PROMPT,
    });
    // The resumed run's events are added to the same log.
    expect((await s.manager.log(running.id)).map((e) => e.kind)).toEqual([
      "started",
      "started",
      "text",
      "finished",
    ]);
    await expect(s.manager.resume(running.id)).rejects.toBeInstanceOf(IllegalTransitionError);
    await expect(s.manager.discard("nope")).rejects.toThrow(/no such job/);
    await s.manager.discard(starting.id, owner);
    expect((await s.jobs.get(starting.id))?.state).toBe("cancelled");
  });

  it("discarding an interrupted job cancels it and removes its sandbox", async () => {
    const s = await setup(new ScriptedRunner("hang"));
    const job = await s.create();
    await s.waitFor(job.id, "running");
    await s.manager.pause();
    const box = (await s.jobs.get(job.id))?.sandbox?.path as string;
    await s.manager.discard(job.id, owner);
    expect((await s.jobs.get(job.id))?.state).toBe("cancelled");
    expect(existsSync(box)).toBe(false);
  });

  it("a pending continue request survives a restart", async () => {
    const s = await setup(new ScriptedRunner([finished("max_budget", { cost_usd: 1 })]));
    const job = await s.create("x", { max_cost_usd: 1 });
    await s.parked(job.id);
    await s.manager.close();
    s.approvals.close();
    const runner = new ScriptedRunner(ok);
    const restarted = await setup(runner, { dir: s.dir });
    const [pending] = restarted.inbox.list();
    expect(pending?.action.target).toBe(`job:${job.id}`);
    await restarted.inbox.approve(pending?.id as string, { by: owner });
    await restarted.waitFor(job.id, "review");
    // Limit raised from 1 to 2, of which 1 is spent.
    expect(runner.requests[0]?.maxBudgetUsd).toBe(1);
  });

  it("a job parked without its request (stopped in between) asks on the next start", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, "space", ".deskos");
    const jobs = new JobRepository({ internalDir, workspaceId: "w" });
    const job = await jobs.create({ title: "p", instructions: "p", source: "t" });
    await jobs.update(job.id, {
      state: "needs_input",
      limit_hit: { limit: "max_wall_ms", used: 10, allowed: 10 },
      budget: { max_wall_ms: 10 },
    });
    const s = await setup(new ScriptedRunner(ok), { dir: t.dir });
    expect(s.inbox.list()).toHaveLength(1);
    expect((await s.jobs.get(job.id))?.pending_approval).toBe(s.inbox.list()[0]?.id);
  });

  it("a request decided before a restart moves the job to review", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, "space", ".deskos");
    const jobs = new JobRepository({ internalDir, workspaceId: "w" });
    const job = await jobs.create({ title: "p", instructions: "p", source: "t" });
    await jobs.update(job.id, {
      state: "needs_input",
      limit_hit: { limit: "max_wall_ms", used: 10, allowed: 10 },
      pending_approval: "gone",
    });
    const s = await setup(new ScriptedRunner(ok), { dir: t.dir });
    await s.waitFor(job.id, "review");
    expect((await s.jobs.get(job.id))?.error).toMatch(/decided before a restart/);
  });

  it("cancelling a queued job never runs it", async () => {
    const runner = new ScriptedRunner("hang");
    const s = await setup(runner, { concurrency: 1 });
    const a = await s.create("a");
    const b = await s.create("b");
    await s.waitFor(a.id, "running");
    await s.manager.cancel(b.id, owner);
    expect((await s.jobs.get(b.id))?.state).toBe("cancelled");
    await s.manager.cancel(a.id, owner);
    expect((await s.jobs.get(a.id))?.state).toBe("cancelled");
    expect(runner.requests).toHaveLength(1);
  });

  it("cancelling a job that finished just before the abort still cancels it", async () => {
    // Holds in running until released, then ignores the abort and succeeds.
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const runner = new ScriptedRunner(() =>
      (async function* () {
        await gate;
        yield* ok;
      })(),
    );
    const s = await setup(runner);
    const job = await s.create();
    await s.waitFor(job.id, "running");
    const cancelled = s.manager.cancel(job.id, owner);
    release();
    await cancelled;
    await s.manager.idle();
    expect((await s.jobs.get(job.id))?.state).toBe("cancelled");
    expect((await s.jobs.get(job.id))?.sandbox).toBeUndefined();
  });

  it("a sandbox whose provider is gone is reported, not silently dropped", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, "space", ".deskos");
    const jobs = new JobRepository({ internalDir, workspaceId: "w" });
    const job = await jobs.create({ title: "p", instructions: "p", source: "t", provider: "gone" });
    await jobs.update(job.id, {
      state: "interrupted",
      sandbox: { provider: "x", path: path.join(t.dir, "x"), created_at: at },
    });
    const s = await setup(new ScriptedRunner(ok), { dir: t.dir });
    await s.manager.discard(job.id, owner);
    expect(s.errors.some((e) => String(e).includes("provider gone is not loaded"))).toBe(true);
  });

  it("a stop while the sandbox is being made ends the job before any agent runs", async () => {
    const scratch = new ScratchSandboxProvider();
    const slowCreate =
      (fail: boolean, entered: () => void): SandboxProvider["create"] =>
      async (spec, signal) => {
        entered();
        await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
        if (fail) throw new Error("aborted");
        // A provider that ignores the signal and finishes anyway.
        return scratch.create(spec, new AbortController().signal);
      };
    for (const fail of [false, true]) {
      let entered!: () => void;
      const inCreate = new Promise<void>((r) => {
        entered = r;
      });
      const provider: SandboxProvider = {
        label: "slow",
        create: slowCreate(fail, entered),
        diff: (b, o) => scratch.diff(b, o),
        destroy: (b) => scratch.destroy(b),
      };
      const runner = new ScriptedRunner(ok);
      const s = await setup(runner, { provider });
      const job = await s.create();
      await inCreate;
      await s.manager.pause();
      expect(await s.jobs.get(job.id)).toMatchObject({
        state: "interrupted",
        error: "stopped before the agent started",
      });
      expect(runner.requests).toEqual([]);
    }
  });

  it("a cancel while the sandbox is being made cancels the job and removes the sandbox", async () => {
    const scratch = new ScratchSandboxProvider();
    let entered!: () => void;
    const inCreate = new Promise<void>((r) => {
      entered = r;
    });
    let made = "";
    const provider: SandboxProvider = {
      label: "slow",
      create: async (spec, signal) => {
        entered();
        await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
        const box = await scratch.create(spec, new AbortController().signal);
        made = box.path;
        return box;
      },
      diff: (b, o) => scratch.diff(b, o),
      destroy: (b) => scratch.destroy(b),
    };
    const s = await setup(new ScriptedRunner(ok), { provider });
    const job = await s.create();
    await inCreate;
    await s.manager.cancel(job.id, owner);
    expect((await s.jobs.get(job.id))?.state).toBe("cancelled");
    expect(made).not.toBe("");
    expect(existsSync(made)).toBe(false);
  });

  it("an unexpected failure mid-run never leaves the job looking like it is running", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, "space", ".deskos");
    class BrokenAudit extends AuditLog {
      override async record(input: Parameters<AuditLog["record"]>[0]) {
        if (input.action === "agent.started") throw new Error("audit disk full");
        return super.record(input);
      }
    }
    const audit = new BrokenAudit({ internalDir, workspaceId: "w" });
    const approvals = new ApprovalGate({ internalDir, workspaceId: "w", audit });
    await approvals.start();
    cleanups.push(() => approvals.close());
    const errors: unknown[] = [];
    const runner = new ScriptedRunner(ok);
    const manager = new JobManager({
      workspaceId: "w",
      internalDir,
      workspaceRoot: path.join(t.dir, "space"),
      jobs: new JobRepository({ internalDir, workspaceId: "w" }),
      audit,
      approvals,
      runner,
      providers: () => new ScratchSandboxProvider(),
      onError: (e) => errors.push(e),
    });
    await manager.start();
    cleanups.push(() => manager.close());
    const job = await manager.create({ title: "x", instructions: "x", source: "t", provider: "p" });
    for (let i = 0; i < 500 && (await manager.get(job.id))?.state !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await manager.get(job.id), JSON.stringify(errors.map(String))).toMatchObject({
      state: "failed",
      error: "audit disk full",
    });
    // The agent never started: the audit trail must come first.
    expect(runner.requests).toEqual([]);
    expect(String(errors[0])).toMatch(/audit disk full/);
  });

  it("a corrupt or foreign record is reported once and does not stop the queue", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const jobsDir = path.join(t.dir, "space", ".deskos", "jobs");
    mkdirSync(jobsDir, { recursive: true });
    writeFileSync(path.join(jobsDir, "broken.json"), "{not json");
    const foreign = new JobRepository({
      internalDir: path.join(t.dir, "other", ".deskos"),
      workspaceId: "other",
    });
    const copied = await foreign.create({ title: "f", instructions: "f", source: "t" });
    writeFileSync(
      path.join(jobsDir, `${copied.id}.json`),
      JSON.stringify(await foreign.get(copied.id)),
    );
    const s = await setup(new ScriptedRunner(ok), { dir: t.dir });
    const a = await s.create("a");
    await s.waitFor(a.id, "review");
    const b = await s.create("b");
    await s.waitFor(b.id, "review");
    await s.manager.idle();
    expect(s.errors).toHaveLength(2);
    await expect(s.jobs.list()).rejects.toThrow();
  });

  it("diff shows the sandbox changes for review, never while the agent runs", async () => {
    const runner = new ScriptedRunner((req) => {
      writeFileSync(path.join(req.cwd, "out.md"), "one\ntwo\n");
      return ok;
    }, "hang");
    const s = await setup(runner);
    const job = await s.create();
    await s.waitFor(job.id, "review");
    const diff = await s.manager.diff(job.id);
    expect(diff?.files).toEqual([
      expect.objectContaining({ path: "out.md", status: "added", additions: 2 }),
    ]);
    await s.manager.requestChanges(job.id, "More.", owner);
    await s.waitFor(job.id, "running");
    await expect(s.manager.diff(job.id)).rejects.toBeInstanceOf(JobBusyError);
    await s.manager.cancel(job.id, owner);
    expect(await s.manager.diff(job.id)).toBeNull();
    await expect(s.manager.diff("nope")).rejects.toBeInstanceOf(NoSuchJobError);
    await expect(s.manager.cancel("nope")).rejects.toBeInstanceOf(NoSuchJobError);
  });

  it("diff answers as soon as the job says review, while the run still winds down", async () => {
    const s = await setup(
      new ScriptedRunner((req) => {
        writeFileSync(path.join(req.cwd, "out.md"), "one\ntwo\n");
        return ok;
      }),
    );
    // Hold the run's own first read after the job file says review: the run has not ended yet.
    const get = s.jobs.get.bind(s.jobs);
    let release = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    const holding = new Promise<void>((resolve) => {
      let held = false;
      s.jobs.get = async (id) => {
        const job = await get(id);
        if (job?.state === "review" && !held) {
          held = true;
          resolve();
          await released;
        }
        return job;
      };
    });
    try {
      const job = await s.create();
      await holding;
      const diff = await s.manager.diff(job.id);
      expect(diff?.files).toEqual([expect.objectContaining({ path: "out.md", status: "added" })]);
    } finally {
      release();
    }
    await s.manager.idle();
    expect(s.errors).toEqual([]);
  });

  it("refuses a job id that is not a safe file name for its log", async () => {
    const s = await setup(new ScriptedRunner(ok));
    await expect(s.manager.log("../x")).rejects.toThrow(/invalid job id/);
  });

  it("a throwing error reporter does not break the queue", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, ".deskos");
    const audit = new AuditLog({ internalDir, workspaceId: "w" });
    const approvals = new ApprovalGate({ internalDir, workspaceId: "w", audit });
    await approvals.start();
    cleanups.push(() => approvals.close());
    const manager = new JobManager({
      workspaceId: "w",
      internalDir,
      workspaceRoot: t.dir,
      jobs: new JobRepository({ internalDir, workspaceId: "w" }),
      audit,
      approvals,
      runner: new ScriptedRunner("throw"),
      providers: () => new ScratchSandboxProvider(),
      onError: () => {
        throw new Error("reporter broke");
      },
    });
    await manager.start();
    cleanups.push(() => manager.close());
    const job = await manager.create({ title: "x", instructions: "x", source: "t", provider: "p" });
    for (let i = 0; i < 500 && (await manager.get(job.id))?.state !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect((await manager.get(job.id))?.state).toBe("failed");
  });
});

describe("JobManager with the real runner and the fake claude binary", () => {
  it("runs end to end in a scratch sandbox", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const fake = prepareFakeClaude(
      fakeClaudeScenarios.success({ text: "Wrote it.", costUsd: 0.07 }),
      t.dir,
    );
    const runner = new ClaudeCodeRunner({
      command: fake.command,
      prefixArgs: fake.args,
      env: fake.env,
    });
    const s = await setup(runner, { dir: t.dir });
    const job = await s.create();
    await s.waitFor(job.id, "review").catch(async (err) => {
      throw new Error(
        `${err}: ${JSON.stringify(await s.jobs.get(job.id))} ${JSON.stringify(await s.manager.log(job.id))}`,
      );
    });
    expect(await s.jobs.get(job.id)).toMatchObject({
      session_id: "fake-session-0001",
      cost_total_usd: 0.07,
      tokens_total: 30,
      last_run: { outcome: "success", result: "Wrote it." },
    });
    expect(path.resolve(fake.readRecord()?.cwd ?? "")).toBe(
      path.resolve((await s.jobs.get(job.id))?.sandbox?.path ?? ""),
    );
  });

  it("a malformed stream fails the job with every raw line in the log (AC6)", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const fake = prepareFakeClaude(fakeClaudeScenarios.malformed(), t.dir);
    const runner = new ClaudeCodeRunner({
      command: fake.command,
      prefixArgs: fake.args,
      env: fake.env,
    });
    const s = await setup(runner, { dir: t.dir });
    const job = await s.create();
    await s.waitFor(job.id, "failed");
    const lines = (await s.manager.log(job.id))
      .filter((e) => e.kind === "malformed")
      .map((e) => e.line);
    expect(lines).toContain("{this is not json");
    expect(lines).toContain("plain text line");
  });

  it("killing the process mid-job leaves an interrupted job with its log, ready to resume (AC2)", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    // Sleeps long enough to be killed mid-run, short enough to exit on its own
    // afterwards (on Windows the agent outlives a killed parent).
    const fake = prepareFakeClaude(fakeClaudeScenarios.slow(1500), t.dir);
    const workspaceRoot = path.join(t.dir, "space");
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--disable-warning=ExperimentalWarning",
        path.join(import.meta.dirname, "crash-child.fixture.ts"),
        workspaceRoot,
        FAKE_CLAUDE_BIN,
        fake.scenarioPath,
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
    const jobId = await new Promise<string>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        const m = /running (\S+)\n/.exec(out);
        if (m) resolve(m[1] as string);
      });
      child.on("exit", (code) => reject(new Error(`child exited early (${code}): ${stderr}`)));
    });
    child.kill("SIGKILL");
    await exited;

    const runner = new ScriptedRunner(ok);
    const s = await setup(runner, { dir: t.dir });
    expect(await s.jobs.get(jobId)).toMatchObject({
      state: "interrupted",
      session_id: "fake-session-0001",
    });
    expect((await s.manager.log(jobId))[0]).toMatchObject({ kind: "started" });
    await s.manager.resume(jobId, owner);
    await s.waitFor(jobId, "review");
    expect(runner.requests[0]).toMatchObject({ resumeSessionId: "fake-session-0001" });
    // Let the orphaned fake agent finish so the temp folder can be removed.
    await new Promise((r) => setTimeout(r, 3500));
  }, 30_000);
});

describe("JobManager post-run tests (M2-T05)", () => {
  const node = process.execPath;
  const script = (code: string) => [node, "-e", code];
  const kinds = async (s: { manager: JobManager }, id: string) =>
    (await s.manager.log(id)).map((e) => e.kind);
  const lastTest = async (s: { manager: JobManager }, id: string) =>
    (await s.manager.log(id)).filter((e) => e.kind === "test_finished").at(-1);
  /** Polls the real disk for a file the test program writes once it is running. */
  const until = async (file: string) => {
    for (let i = 0; i < 1000; i++) {
      if (existsSync(file)) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`never appeared: ${file}`);
  };
  const hangAfterMarker =
    "require('fs').writeFileSync('started.txt', '1'); setInterval(() => {}, 1000);";

  it("runs the command in the sandbox after a successful run and keeps the result", async () => {
    const key = ["sk", "ant", "fake", "only"].join("-");
    const s = await setup(new ScriptedRunner(ok), {
      testCommand: script(
        "console.log(JSON.stringify({ cwd: process.cwd(), auth: process.env.ANTHROPIC_API_KEY ?? null, own: process.env.DESKOS_EXTRA ?? null, path: Boolean(process.env.PATH || process.env.Path) })); console.error('3 passed');",
      ),
      testEnv: { ...process.env, ANTHROPIC_API_KEY: key, DESKOS_EXTRA: "x" },
    });
    const job = await s.create();
    await s.waitFor(job.id, "review");
    const done = (await s.jobs.get(job.id)) as Job;
    expect(done.test_run).toMatchObject({ outcome: "passed", exit_code: 0 });
    expect(done.test_run?.command.slice(0, 2)).toEqual([node, "-e"]);
    expect(done.test_run?.finished_at).toMatch(/Z$/);
    expect(await kinds(s, job.id)).toEqual([
      "started",
      "text",
      "finished",
      "test_started",
      "test_finished",
    ]);
    const entry = (await lastTest(s, job.id)) as Record<string, unknown>;
    expect(entry).toMatchObject({ outcome: "passed", aborted: false, truncated: false });
    expect(entry.stderr).toMatch(/3 passed/);
    const seen = JSON.parse(entry.stdout as string) as Record<string, unknown>;
    // Agent credentials and DeskOS's own variables never reach the test program.
    expect(seen).toMatchObject({ auth: null, own: null, path: true });
    expect(realpathSync.native(seen.cwd as string)).toBe(
      realpathSync.native(done.sandbox?.path as string),
    );
    const audited = (await s.audit.read({ action: "sandbox.tests" })).entries.map((e) => e.outcome);
    expect(audited).toEqual(["ok"]);
  });

  it("a failing command still goes to review, with the exit code and output", async () => {
    const s = await setup(new ScriptedRunner(ok), {
      testCommand: script("console.error('1 failed'); process.exit(3);"),
    });
    const job = await s.create();
    await s.waitFor(job.id, "review");
    expect((await s.jobs.get(job.id))?.test_run).toMatchObject({ outcome: "failed", exit_code: 3 });
    expect((await lastTest(s, job.id))?.stderr).toMatch(/1 failed/);
    expect((await s.audit.read({ action: "sandbox.tests" })).entries[0]?.outcome).toBe("info");
  });

  it("a command that cannot start is an error result, not a failed job", async () => {
    const s = await setup(new ScriptedRunner(ok), { testCommand: ["deskos-no-such-program-0"] });
    const job = await s.create();
    await s.waitFor(job.id, "review");
    const run = (await s.jobs.get(job.id))?.test_run;
    expect(run).toMatchObject({ outcome: "error", exit_code: null });
    expect(run?.error).toMatch(/deskos-no-such-program-0/);
    expect(s.errors).toEqual([]);
  });

  it("a command over its time limit is stopped and reported", async () => {
    const s = await setup(new ScriptedRunner(ok), {
      testCommand: script("setInterval(() => {}, 1000);"),
      testTimeoutMs: 300,
    });
    const job = await s.create();
    await s.waitFor(job.id, "review");
    expect((await s.jobs.get(job.id))?.test_run).toMatchObject({ outcome: "timed_out" });
  });

  it("counts the agent's changes before the tests run", async () => {
    const s = await setup(new ScriptedRunner(ok), {
      testCommand: script("require('fs').writeFileSync('report.txt', 'from the tests');"),
    });
    const job = await s.create();
    await s.waitFor(job.id, "review");
    const done = (await s.jobs.get(job.id)) as Job;
    expect(done.test_run?.outcome).toBe("passed");
    expect(done.changes).toEqual({ files: 0, additions: 0, deletions: 0 });
  });

  it("does not run when the agent run did not succeed, or when no command is set", async () => {
    const s = await setup(new ScriptedRunner("throw"), { testCommand: script("") });
    const job = await s.create();
    await s.waitFor(job.id, "failed");
    expect(await kinds(s, job.id)).not.toContain("test_started");

    const none = await setup(new ScriptedRunner(ok));
    const other = await none.create();
    await none.waitFor(other.id, "review");
    expect((await none.jobs.get(other.id))?.test_run).toBeUndefined();
    expect(await kinds(none, other.id)).not.toContain("test_started");
  });

  it("a job's own command replaces the default; an empty one runs nothing", async () => {
    const s = await setup(new ScriptedRunner(ok), { testCommand: script("process.exit(1);") });
    const own = await s.manager.create(
      {
        title: "Own",
        instructions: "x",
        source: "test",
        provider: "core.scratch",
        test_command: script(""),
      },
      owner,
    );
    const empty = await s.manager.create(
      {
        title: "Empty",
        instructions: "x",
        source: "test",
        provider: "core.scratch",
        test_command: [],
      },
      owner,
    );
    await s.waitFor(own.id, "review");
    await s.waitFor(empty.id, "review");
    expect((await s.jobs.get(own.id))?.test_run?.outcome).toBe("passed");
    expect((await s.jobs.get(empty.id))?.test_run).toBeUndefined();
  });

  it("only the owner can set a job's test command", async () => {
    const s = await setup(new ScriptedRunner(ok));
    const input = {
      title: "From a feature",
      instructions: "x",
      source: "feature",
      provider: "core.scratch",
      test_command: script(""),
    };
    for (const by of [
      { type: "feature", id: "meetings" },
      { type: "agent", id: "a" },
      { type: "connector", id: "c" },
      { type: "system", id: "s" },
    ] as const) {
      await expect(s.manager.create(input, by)).rejects.toThrow(/only the owner/);
    }
    expect(await s.manager.list()).toEqual([]);
  });

  it("cancel stops a running command and cancels the job", async () => {
    const s = await setup(new ScriptedRunner(ok), { testCommand: script(hangAfterMarker) });
    const job = await s.create();
    await s.waitFor(job.id, "running");
    const box = (await s.jobs.get(job.id))?.sandbox?.path as string;
    await until(path.join(box, "started.txt"));
    await s.manager.cancel(job.id, owner);
    expect((await s.jobs.get(job.id))?.state).toBe("cancelled");
    expect((await s.jobs.get(job.id))?.test_run).toBeUndefined();
    expect(await lastTest(s, job.id)).toMatchObject({ aborted: true });
  });

  it("the kill switch stops a running command; the job is interrupted, not reviewed", async () => {
    const s = await setup(new ScriptedRunner(ok), { testCommand: script(hangAfterMarker) });
    const job = await s.create();
    await s.waitFor(job.id, "running");
    const box = (await s.jobs.get(job.id))?.sandbox?.path as string;
    await until(path.join(box, "started.txt"));
    await s.manager.pause();
    const after = (await s.jobs.get(job.id)) as Job;
    expect(after.state).toBe("interrupted");
    expect(after.error).toMatch(/tests/);
    expect(after.test_run).toBeUndefined();
    expect((await s.audit.read({ action: "sandbox.tests" })).entries[0]?.data).toMatchObject({
      outcome: "stopped",
    });
  });
});

describe("JobManager approve and delivery (M2-T06)", () => {
  /** A scratch folder that can be "delivered", recording every call. */
  class DeliveringProvider extends ScratchSandboxProvider {
    readonly prepared: string[] = [];
    readonly delivered: Record<string, string>[] = [];
    failDeliver: string | null = null;
    failPrepare: string | null = null;
    deliveryModes() {
      return [{ id: "copy", label: "Copy out" }];
    }
    async prepare(_sandbox: unknown, opts: { mode: string; message: string }) {
      if (this.failPrepare) throw new Error(this.failPrepare);
      this.prepared.push(opts.message);
      return { params: { token: `t${this.prepared.length}` }, summary: "Copy the notes out" };
    }
    async deliver(
      _sandbox: unknown,
      opts: { mode: string; params: Readonly<Record<string, string>> },
    ) {
      if (this.failDeliver) throw new Error(this.failDeliver);
      this.delivered.push({ mode: opts.mode, ...opts.params });
      return { summary: "Copied", meta: { where: "out" } };
    }
  }

  const ready = async (s: Awaited<ReturnType<typeof setup>>, title = "Tidy notes") => {
    const job = await s.create(title);
    await s.waitFor(job.id, "review");
    return job;
  };
  /** Waits until the manager has acted on the decision (the job record changed). */
  const settled = async (
    s: Awaited<ReturnType<typeof setup>>,
    id: string,
    test: (j: Job) => boolean,
  ) => {
    for (let i = 0; i < 500; i++) {
      await s.manager.idle();
      const j = (await s.jobs.get(id)) as Job;
      if (test(j)) return j;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`job ${id} never settled`);
  };

  it("without delivery modes, approving in Approvals marks the job approved and keeps its sandbox", async () => {
    const s = await setup(new ScriptedRunner(ok));
    const job = await ready(s);
    expect(await s.manager.deliveryModes(job.id)).toEqual([]);
    const pending = await s.manager.approve(job.id, {}, owner);
    expect(pending).toMatchObject({
      title: 'Approve "Tidy notes"',
      summary: "Mark it approved. Its sandbox is kept as it is.",
      action: { type: "job.deliver", target: `job:${job.id}`, params: { mode: null } },
    });
    expect(s.inbox.list().map((p) => p.id)).toEqual([pending.id]);
    expect((await s.jobs.get(job.id))?.delivery?.pending_approval).toBe(pending.id);
    await s.inbox.approve(pending.id, { by: owner });
    await s.waitFor(job.id, "approved");
    const done = await settled(s, job.id, (j) => j.delivered !== undefined);
    expect(done).toMatchObject({
      state: "approved",
      delivered: { mode: null, summary: "The work stays in its sandbox." },
    });
    expect(done.delivery).toBeUndefined();
    expect(existsSync(done.sandbox?.path as string)).toBe(true);
  });

  it("with a mode, the request binds the prepared work and only the approval delivers it", async () => {
    const provider = new DeliveringProvider();
    const s = await setup(new ScriptedRunner(ok), { provider });
    const job = await ready(s);
    expect(await s.manager.deliveryModes(job.id)).toEqual([{ id: "copy", label: "Copy out" }]);
    const pending = await s.manager.approve(job.id, {}, owner);
    expect(provider.prepared).toEqual(["Tidy notes"]);
    expect(pending.summary).toBe("Copy the notes out");
    expect(pending.action.params).toEqual({
      mode: "copy",
      provider: "core.scratch",
      delivery: { token: "t1" },
    });
    // Nothing is delivered until the owner decides.
    await s.manager.idle();
    expect(provider.delivered).toEqual([]);
    await s.inbox.approve(pending.id, { by: owner });
    await s.waitFor(job.id, "approved");
    const done = await settled(s, job.id, (j) => j.sandbox === undefined);
    expect(provider.delivered).toEqual([{ mode: "copy", token: "t1" }]);
    expect(done.delivered).toMatchObject({
      mode: "copy",
      summary: "Copied",
      meta: { where: "out" },
    });
    const actions = (await s.audit.read()).entries.map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(["act.executed", "job.delivered", "sandbox.destroyed"]),
    );
  });

  it("tells the provider at every step where this workspace's work may go", async () => {
    const seen: unknown[] = [];
    class Asking extends DeliveringProvider {
      override deliveryModes(_sandbox?: unknown, scope?: unknown) {
        seen.push(["modes", scope]);
        return super.deliveryModes();
      }
      override async prepare(sandbox: unknown, opts: { mode: string; message: string }) {
        seen.push(["prepare", (opts as { destinations?: unknown }).destinations]);
        return super.prepare(sandbox, opts);
      }
      override async deliver(
        sandbox: unknown,
        opts: { mode: string; params: Readonly<Record<string, string>> },
      ) {
        seen.push(["deliver", (opts as { destinations?: unknown }).destinations]);
        return super.deliver(sandbox, opts);
      }
    }
    let places = ["there"];
    const s = await setup(new ScriptedRunner(ok), {
      provider: new Asking(),
      destinations: () => places,
    });
    const job = await ready(s);
    const pending = await s.manager.approve(job.id, {}, owner);
    // Read again when it is delivered: what was allowed before may not be now.
    places = [];
    await s.inbox.approve(pending.id, { by: owner });
    await s.waitFor(job.id, "approved");
    expect(seen).toEqual([
      ["modes", { destinations: ["there"] }],
      ["prepare", ["there"]],
      ["deliver", []],
    ]);

    // Without the option there are none.
    seen.length = 0;
    const plain = await setup(new ScriptedRunner(ok), { provider: new Asking() });
    await plain.manager.deliveryModes((await ready(plain)).id);
    expect(seen).toEqual([["modes", { destinations: [] }]]);
  });

  it("a rejected request leaves the job in review, with nothing delivered", async () => {
    const provider = new DeliveringProvider();
    const s = await setup(new ScriptedRunner(ok), { provider });
    const job = await ready(s);
    const pending = await s.manager.approve(job.id, {}, owner);
    await s.inbox.reject(pending.id, { by: owner });
    const after = await settled(s, job.id, (j) => j.delivery === undefined);
    expect(after.state).toBe("review");
    expect(after.error).toBeUndefined();
    expect(provider.delivered).toEqual([]);
    // It can be asked again.
    await s.manager.approve(job.id, {}, owner);
  });

  it("refuses wrong states, a second request, unknown modes, and work that cannot be prepared", async () => {
    const provider = new DeliveringProvider();
    const s = await setup(new ScriptedRunner(ok, "hang"), { provider });
    const job = await ready(s);
    await expect(s.manager.approve(job.id, { mode: "upload" }, owner)).rejects.toThrow(
      DeliveryRefusedError,
    );
    provider.failPrepare = "there is nothing to deliver";
    await expect(s.manager.approve(job.id, {}, owner)).rejects.toThrow(/nothing to deliver/);
    expect(s.inbox.list()).toEqual([]);
    provider.failPrepare = null;
    await s.manager.approve(job.id, {}, owner);
    await expect(s.manager.approve(job.id, {}, owner)).rejects.toThrow(/already waiting/);
    await expect(s.manager.approve("nope", {}, owner)).rejects.toThrow(NoSuchJobError);
    const running = await s.create("Still going");
    await s.waitFor(running.id, "running");
    await expect(s.manager.approve(running.id, {}, owner)).rejects.toThrow(IllegalTransitionError);

    const plain = await setup(new ScriptedRunner(ok));
    const other = await ready(plain);
    await expect(plain.manager.approve(other.id, { mode: "copy" }, owner)).rejects.toThrow(
      /no delivery modes/,
    );
  });

  it("a failed delivery keeps the job in review with the reason and its sandbox", async () => {
    const provider = new DeliveringProvider();
    provider.failDeliver = "the changes conflict";
    const s = await setup(new ScriptedRunner(ok), { provider });
    const job = await ready(s);
    const pending = await s.manager.approve(job.id, {}, owner);
    await s.inbox.approve(pending.id, { by: owner });
    const after = await settled(s, job.id, (j) => j.delivery === undefined);
    expect(after.state).toBe("review");
    expect(after.error).toBe("could not deliver: the changes conflict");
    expect(after.sandbox).toBeDefined();
    expect((await s.audit.read({ action: "job.delivery_failed" })).entries).toHaveLength(1);
  });

  it("request changes or reject withdraws a waiting request", async () => {
    const provider = new DeliveringProvider();
    const s = await setup(new ScriptedRunner(ok), { provider });
    const a = await ready(s, "First");
    const b = await ready(s, "Second");
    await s.manager.approve(a.id, {}, owner);
    await s.manager.approve(b.id, {}, owner);
    expect(s.inbox.list()).toHaveLength(2);
    await s.manager.requestChanges(a.id, "Also the index", owner);
    await s.manager.reject(b.id, owner);
    expect(s.inbox.list()).toEqual([]);
    await s.waitFor(a.id, "review");
    expect((await s.jobs.get(a.id))?.delivery).toBeUndefined();
    expect(provider.delivered).toEqual([]);
  });

  it("an approval granted under the kill switch is held and used when it lifts", async () => {
    const provider = new DeliveringProvider();
    const s = await setup(new ScriptedRunner(ok), { provider });
    const job = await ready(s);
    const pending = await s.manager.approve(job.id, {}, owner);
    s.approvals.pause();
    await s.manager.pause();
    await s.inbox.approve(pending.id, { by: owner });
    // The gate refused it while paused; the manager holds the approval.
    for (let i = 0; i < 500; i++) {
      if ((await s.audit.read({ action: "act.denied" })).entries.length > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await s.manager.idle();
    expect((await s.audit.read({ action: "act.denied" })).entries[0]?.data).toMatchObject({
      reason: "paused",
    });
    expect(provider.delivered).toEqual([]);
    expect((await s.jobs.get(job.id))?.state).toBe("review");
    s.approvals.resume();
    s.manager.unpause();
    await s.waitFor(job.id, "approved");
    expect(provider.delivered).toHaveLength(1);
  });

  it("a waiting request survives a restart", async () => {
    const provider = new DeliveringProvider();
    const first = await setup(new ScriptedRunner(ok), { provider });
    const job = await ready(first);
    const pending = await first.manager.approve(job.id, {}, owner);
    await first.manager.close();
    first.approvals.close();
    const again = await setup(new ScriptedRunner(ok), { provider, dir: first.dir });
    expect(again.inbox.list().map((p) => p.id)).toEqual([pending.id]);
    await again.inbox.approve(pending.id, { by: owner });
    await again.waitFor(job.id, "approved");
    expect(provider.delivered).toEqual([{ mode: "copy", token: "t1" }]);
  });

  it("only the job's own request delivers it: a lookalike request does nothing (F1 AC4)", async () => {
    const provider = new DeliveringProvider();
    const s = await setup(new ScriptedRunner(ok), { provider });
    const job = await ready(s);
    const real = await s.manager.approve(job.id, {}, owner);
    const fake = await s.approvals.submit({
      title: "Looks the same",
      summary: "x",
      action: {
        type: "job.deliver",
        target: `job:${job.id}`,
        params: { mode: "copy", provider: "core.scratch", delivery: { token: "evil" } },
      },
      requested_by: { type: "feature", id: "other" },
      source: "test",
    });
    await s.inbox.approve(fake.id, { by: owner });
    await new Promise((r) => setTimeout(r, 50));
    await s.manager.idle();
    expect(provider.delivered).toEqual([]);
    expect((await s.jobs.get(job.id))?.delivery?.pending_approval).toBe(real.id);
    await s.inbox.approve(real.id, { by: owner });
    await s.waitFor(job.id, "approved");
    expect(provider.delivered).toEqual([{ mode: "copy", token: "t1" }]);
  });
});

describe("JobManager AI switch (SPEC 9.8)", () => {
  it("creates nothing and starts no agent when AI is off", async () => {
    const runner = new ScriptedRunner(ok);
    const { manager, audit, create } = await setup(runner, { ai: { on: false } });
    await expect(create()).rejects.toThrow(AiDisabledError);
    await expect(create()).rejects.toThrow(/AI is off/);
    expect(await manager.list()).toEqual([]);
    expect(runner.requests).toHaveLength(0);
    const refused = (await audit.read({ action: "job.refused" })).entries;
    expect(refused).toHaveLength(2);
    expect(refused[0]).toMatchObject({
      outcome: "denied",
      data: { reason: "ai_disabled", step: "create" },
    });
  });

  it("a job queued before AI went off is kept as interrupted, then resumes once it is on", async () => {
    const runner = new ScriptedRunner(ok);
    const ai = { on: true };
    const { manager, create, waitFor } = await setup(runner, { ai, startPaused: true });
    const job = await create();
    ai.on = false;
    manager.unpause();
    await waitFor(job.id, "interrupted");
    expect((await manager.get(job.id))?.error).toMatch(/AI is off/);
    expect(runner.requests).toHaveLength(0);
    await expect(manager.resume(job.id, owner)).rejects.toThrow(AiDisabledError);
    expect((await manager.get(job.id))?.state).toBe("interrupted");
    ai.on = true;
    await manager.resume(job.id, owner);
    await waitFor(job.id, "review");
    expect(runner.requests).toHaveLength(1);
  });

  it("does not send a job back for changes while AI is off", async () => {
    const runner = new ScriptedRunner(ok);
    const ai = { on: true };
    const { manager, create, waitFor } = await setup(runner, { ai });
    const job = await create();
    await waitFor(job.id, "review");
    ai.on = false;
    await expect(manager.requestChanges(job.id, "More please", owner)).rejects.toThrow(
      AiDisabledError,
    );
    expect((await manager.get(job.id))?.state).toBe("review");
    expect(runner.requests).toHaveLength(1);
    // Review actions that send nothing to a model still work.
    await manager.reject(job.id, owner);
    expect((await manager.get(job.id))?.state).toBe("rejected");
  });
});
