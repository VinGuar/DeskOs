import path from "node:path";
import { z } from "zod";
import { type AgentEvent, type AgentRunner, sandboxEnv } from "../agents/agent-runner.ts";
import { AiDisabledError } from "../ai-switch.ts";
import {
  type Approval,
  ApprovalDeniedError,
  type ApprovalGate,
  type Decision,
  NotPendingError,
  type PendingAction,
} from "../approvals/approval-gate.ts";
import type { AuditActor, AuditLog } from "../audit/audit-log.ts";
import { type Clock, systemClock } from "../clock.ts";
import type {
  CreateJobInput,
  Job,
  JobLimit,
  JobPatch,
  JobRepository,
  JobState,
} from "../entities/jobs.ts";
import { defineTopic, type EventBus, type WorkspaceBus } from "../events/bus.ts";
import type {
  DeliveryMode,
  DeliveryScope,
  Sandbox,
  SandboxDiff,
  SandboxProvider,
} from "../sandbox/sandbox.ts";
import { JsonlLog } from "../storage/jsonl-log.ts";
import { KeyedLock } from "../util/keyed-lock.ts";
import { assertTransition, canTransition, IllegalTransitionError } from "./job-states.ts";
import { DEFAULT_TEST_TIMEOUT_MS, runTests, type TestRunResult } from "./test-run.ts";

export const DEFAULT_JOB_CONCURRENCY = 3;
/** Smallest budget the agent CLI can be given (it takes dollars with two decimals). */
export const MIN_RUN_BUDGET_USD = 0.01;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const SYSTEM: AuditActor = Object.freeze({ type: "system", id: "job-manager" });
export const CONTINUE_PROMPT = "Continue where you left off.";
/** States where the agent is, or is about to be, at work: a message waits for the run to end. */
const WORKING: readonly JobState[] = ["queued", "starting", "running", "needs_input"];

/** States in which a live run may touch the sandbox: being made, worked in, or removed. */
const SANDBOX_IN_USE: ReadonlySet<JobState> = new Set(["starting", "running", "cancelled"]);

/** The job's agent is running; its sandbox cannot be read safely right now. */
export class JobBusyError extends Error {
  constructor(id: string) {
    super(`job ${id} is running; try again when it stops`);
    this.name = "JobBusyError";
  }
}

export class NoSuchJobError extends Error {
  constructor(id: string) {
    super(`no such job: ${id}`);
    this.name = "NoSuchJobError";
  }
}

/** A job changed without changing state (an approve request made or answered). */
export const jobUpdatedTopic = defineTopic("job.updated", z.object({ job_id: z.string() }));

/** Approve was asked for a job that cannot be delivered that way. */
export class DeliveryRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryRefusedError";
  }
}

export const jobStateTopic = defineTopic(
  "job.state",
  z.object({ job_id: z.string(), from: z.string(), to: z.string() }),
);

const logEntrySchema = z.looseObject({ kind: z.string(), at: z.string() });
export type JobLogEntry = z.output<typeof logEntrySchema>;

/**
 * An entry was added to a job's log: an agent event, a test step, or the
 * owner's feedback (`kind: "feedback"`). Carries the entry so a transcript
 * can follow the job live (F13 job chat). Agent output in it is untrusted.
 */
export const jobLogTopic = defineTopic(
  "job.log",
  z.object({ job_id: z.string(), entry: logEntrySchema }),
);

export interface JobManagerOptions {
  workspaceId: string;
  /** The workspace's `.deskos` folder. Sandboxes and job logs go under it. */
  internalDir: string;
  /** The workspace folder: what a job may touch by default (SPEC 3.3). */
  workspaceRoot: string;
  jobs: JobRepository;
  audit: AuditLog;
  approvals: ApprovalGate;
  runner: AgentRunner;
  /** Looks up a sandbox provider by its extension id. */
  providers: (id: string) => SandboxProvider | undefined;
  bus?: EventBus;
  clock?: Clock;
  concurrency?: number;
  /** Tool rules every agent run gets, for example from the pack. */
  allowedTools?: readonly string[];
  /**
   * Program and arguments run in the sandbox after each successful agent
   * run (F1 review screen), unless the job names its own. None: no tests.
   */
  testCommand?: readonly string[];
  /** Limit for one test run. Default 10 minutes. */
  testTimeoutMs?: number;
  /** Environment the test command's allowlist is taken from. Default: this process's. */
  testEnv?: Readonly<Record<string, string | undefined>>;
  /**
   * The workspace's AI switch (SPEC 9.8), read before every agent run. Off:
   * no job is created, resumed, or sent back, and a queued job does not start.
   * Default: on.
   */
  aiEnabled?: () => boolean;
  /**
   * Places outside this machine approved work may be delivered to, read at
   * every step (offer, prepare, deliver). Default: none.
   */
  destinations?: () => readonly string[];
  onError?: (err: unknown) => void;
}

interface Active {
  controller: AbortController;
  /** Why the run was stopped, if we stopped it. */
  stop: "cancel" | "interrupt" | null;
  done: Promise<void>;
}

interface Overrun {
  limit: JobLimit;
  used: number | null;
  allowed: number | null;
}

type Finished = Extract<AgentEvent, { kind: "finished" }>;

/**
 * Runs a workspace's jobs: queue, sandboxes, agent runs, limits, recovery.
 * Design: DECISIONS.md "Job state machine, limits, and recovery (M2-T03)".
 */
export class JobManager {
  readonly workspaceId: string;
  readonly #o: JobManagerOptions;
  readonly #clock: Clock;
  readonly #bus: WorkspaceBus | null;
  readonly #concurrency: number;
  readonly #onError: (err: unknown) => void;
  readonly #lock = new KeyedLock();
  readonly #active = new Map<string, Active>();
  readonly #watching = new Set<string>();
  /** Approvals that arrived while the gate's kill switch was on, by job id. */
  readonly #deferred = new Map<
    string,
    { kind: "continue" | "deliver"; pendingId: string; approval: Approval }
  >();
  readonly #background = new Set<Promise<unknown>>();
  readonly #reportedInvalid = new Set<string>();
  #started = false;
  #paused = false;
  #closed = false;
  #kicking = false;
  #kickAgain = false;

  constructor(opts: JobManagerOptions) {
    if (opts.jobs.workspaceId !== opts.workspaceId || opts.audit.workspaceId !== opts.workspaceId) {
      throw new Error("job repository and audit log must belong to this workspace");
    }
    if (opts.approvals.workspaceId !== opts.workspaceId) {
      throw new Error("approval gate belongs to another workspace");
    }
    this.workspaceId = opts.workspaceId;
    this.#o = opts;
    this.#clock = opts.clock ?? systemClock;
    this.#bus = opts.bus ? opts.bus.forWorkspace(opts.workspaceId) : null;
    this.#concurrency = opts.concurrency ?? DEFAULT_JOB_CONCURRENCY;
    if (!(Number.isInteger(this.#concurrency) && this.#concurrency >= 1)) {
      throw new Error("concurrency must be an integer >= 1");
    }
    this.#onError = opts.onError ?? (() => {});
  }

  /**
   * Marks jobs a previous run left mid-flight as interrupted (F1 AC2),
   * reattaches to pending continue requests, starts the queue.
   */
  async start(opts: { paused?: boolean } = {}): Promise<void> {
    if (this.#started) throw new Error("job manager already started");
    this.#started = true;
    this.#paused = opts.paused ?? false;
    for (const job of await this.#o.jobs.list({}, this.#invalid)) {
      try {
        if (job.state === "starting" || job.state === "running") {
          await this.#transition(job.id, "interrupted", {
            error: "DeskOS stopped while this job was running",
          });
        } else if (job.state === "needs_input") {
          if (job.pending_approval) this.#watch(job.id, job.pending_approval);
          // Stopped between parking the job and asking: ask now.
          else if (job.limit_hit) await this.#askToContinue(job.id);
        } else if (job.state === "review" && job.delivery) {
          this.#watchDelivery(job.id, job.delivery.pending_approval);
        }
      } catch (err) {
        // One bad record must not keep the rest of the queue from starting.
        this.#report(err);
      }
    }
    this.#kick();
  }

  async create(
    input: CreateJobInput & { provider: string },
    by: AuditActor = SYSTEM,
  ): Promise<Job> {
    this.#requireOpen();
    await this.#requireAi(by, "create");
    if (input.test_command !== undefined && by.type !== "user") {
      // A command is code DeskOS runs. Features build jobs from ingested content (SPEC 9.4).
      throw new Error("only the owner can set a job's test command");
    }
    const job = await this.#o.jobs.create(input);
    await this.#o.audit.record({
      actor: by,
      action: "job.created",
      outcome: "ok",
      target: job.id,
      data: { title: job.title, provider: input.provider },
    });
    this.#kick();
    return job;
  }

  get(id: string): Promise<Job | undefined> {
    return this.#o.jobs.get(id);
  }

  /** Oldest first. Records that cannot be read are reported once and left out. */
  list(): Promise<Job[]> {
    return this.#o.jobs.list({}, this.#invalid);
  }

  /** The job's event log, oldest first. */
  async log(id: string): Promise<JobLogEntry[]> {
    return (await this.#logFor(id).read()).records;
  }

  /**
   * What the job changed in its sandbox, for review. Null when it has no
   * sandbox. Throws JobBusyError while its agent runs: a provider may need
   * the sandbox to itself to compute a diff. Held under the job's lock, so no
   * run starts while it is read. A run counts until its last bookkeeping is
   * done, a moment after the job file says review: by then the agent and the
   * tests are over, so the state decides, not the run alone.
   */
  async diff(id: string, opts: { maxPatchBytes?: number } = {}): Promise<SandboxDiff | null> {
    return this.#lock.run(id, async () => {
      const job = await this.#o.jobs.get(id);
      if (!job) throw new NoSuchJobError(id);
      if (this.#active.has(id) && SANDBOX_IN_USE.has(job.state)) throw new JobBusyError(id);
      if (!job.sandbox) return null;
      const provider = job.provider ? this.#o.providers(job.provider) : undefined;
      if (!provider) throw new Error(`sandbox provider ${job.provider} is not loaded`);
      return provider.diff(job.sandbox as Sandbox, {
        maxPatchBytes: opts.maxPatchBytes ?? MAX_PATCH_BYTES,
      });
    });
  }

  /** Stops a job for good. A running agent is killed; the sandbox is destroyed. */
  async cancel(id: string, by: AuditActor = SYSTEM): Promise<void> {
    const active = this.#active.get(id);
    if (active) {
      active.stop = "cancel";
      active.controller.abort();
      await active.done;
      // The run may have ended on its own just before the abort landed.
      const after = await this.#o.jobs.get(id);
      if (!after || after.state === "cancelled" || !canTransition(after.state, "cancelled")) return;
    }
    const before = await this.#o.jobs.get(id);
    await this.#transition(
      id,
      "cancelled",
      { pending_approval: undefined, delivery: undefined },
      by,
    );
    this.#deferred.delete(id);
    // Take the continue or approve request out of the inbox; nothing is left to decide.
    await this.#withdraw(before?.pending_approval, by);
    await this.#withdraw(before?.delivery?.pending_approval, by);
    await this.#destroySandbox(id);
  }

  async #withdraw(pendingId: string | undefined, by: AuditActor): Promise<void> {
    if (!pendingId) return;
    await this.#o.approvals.cancel(pendingId, by).catch((err: unknown) => {
      if (!(err instanceof NotPendingError)) this.#report(err);
    });
  }

  /** Delivery modes the job's sandbox offers. Empty: approving only marks it approved. */
  async deliveryModes(id: string): Promise<DeliveryMode[]> {
    const job = await this.#o.jobs.get(id);
    if (!job) throw new NoSuchJobError(id);
    const provider = job.provider ? this.#o.providers(job.provider) : undefined;
    if (!job.sandbox || !provider?.deliveryModes) return [];
    const modes = await provider.deliveryModes(job.sandbox as Sandbox, this.#scope());
    return modes.map((m) => ({
      id: m.id,
      label: m.label,
      ...(m.destination === undefined ? {} : { destination: m.destination }),
    }));
  }

  #scope(): DeliveryScope {
    return { destinations: this.#o.destinations?.() ?? [] };
  }

  /**
   * From review: ask the owner to approve the job (F1). With a mode, the
   * provider first fixes the work (for example as one recorded change), and
   * the request names exactly that; once approved in Approvals it is
   * delivered through the gate (F1 AC4: no other path delivers). Without
   * modes, approving marks the job approved and keeps its sandbox.
   */
  async approve(
    id: string,
    opts: { mode?: string } = {},
    by: AuditActor = SYSTEM,
  ): Promise<PendingAction> {
    const pending = await this.#lock.run(id, async () => {
      const job = await this.#o.jobs.get(id);
      if (!job) throw new NoSuchJobError(id);
      if (job.state !== "review") throw new IllegalTransitionError(job.state, "approved");
      if (job.delivery)
        throw new DeliveryRefusedError("an approve request is already waiting in Approvals");
      const provider = job.provider ? this.#o.providers(job.provider) : undefined;
      const sandbox = job.sandbox as Sandbox | undefined;
      const modes =
        sandbox && provider?.deliveryModes
          ? await provider.deliveryModes(sandbox, this.#scope())
          : [];
      let mode: string | null = null;
      let params: Record<string, string> = {};
      let summary = "Mark it approved. Its sandbox is kept as it is.";
      if (modes.length > 0) {
        const chosen = opts.mode ?? (modes.length === 1 ? modes[0]?.id : undefined);
        if (!chosen || !modes.some((m) => m.id === chosen)) {
          throw new DeliveryRefusedError(`choose one of: ${modes.map((m) => m.id).join(", ")}`);
        }
        if (!provider?.prepare || !provider.deliver || !sandbox) {
          throw new DeliveryRefusedError(`provider ${job.provider} cannot deliver`);
        }
        let prepared: Awaited<ReturnType<NonNullable<SandboxProvider["prepare"]>>>;
        try {
          prepared = await provider.prepare(sandbox, {
            mode: chosen,
            message: job.title,
            ...this.#scope(),
          });
        } catch (err) {
          throw new DeliveryRefusedError(errorMessage(err));
        }
        mode = chosen;
        params = { ...prepared.params };
        summary = prepared.summary;
      } else if (opts.mode !== undefined) {
        throw new DeliveryRefusedError("this job's sandbox has no delivery modes");
      }
      const request = await this.#o.approvals.submit({
        title: `Approve "${job.title}"`,
        summary,
        action: {
          type: "job.deliver",
          target: `job:${id}`,
          params: { mode, provider: job.provider ?? null, delivery: params },
        },
        requested_by: by,
        source: "jobs",
      });
      await this.#o.jobs.update(id, {
        delivery: { pending_approval: request.id, mode, params, summary },
        error: undefined,
      });
      return request;
    });
    this.#updated(id);
    this.#watchDelivery(id, pending.id);
    return pending;
  }

  #updated(id: string): void {
    if (!this.#bus) return;
    this.#bus.publish(jobUpdatedTopic, { job_id: id }).catch((e: unknown) => this.#report(e));
  }

  #watchDelivery(id: string, pendingId: string): void {
    if (this.#watching.has(pendingId)) return;
    this.#watching.add(pendingId);
    // Not tracked by idle(): it waits on a person.
    void (async () => {
      try {
        const decision = await this.#o.approvals.awaitDecision(pendingId).catch((err: unknown) => {
          if (err instanceof NotPendingError) return null;
          throw err;
        });
        if (this.#closed) return;
        // Waiting was untracked; acting on the answer is tracked, so idle() and close() wait for it.
        const work = this.#decideDelivery(id, pendingId, decision);
        this.#track(work);
        await work;
      } finally {
        this.#watching.delete(pendingId);
      }
    })().catch((err: unknown) => this.#report(err));
  }

  /**
   * The owner answered an approve request. Delivery runs inside the gate's
   * execute, from the approved action's own params, under the job's lock
   * so nothing else (request changes, reject) can run at the same time.
   */
  async #decideDelivery(id: string, pendingId: string, decision: Decision | null): Promise<void> {
    const job = await this.#o.jobs.get(id);
    if (job?.state !== "review" || job.delivery?.pending_approval !== pendingId) return;
    if (decision?.kind !== "approval") {
      const why =
        decision === null
          ? "the approve request was decided before a restart; approve again"
          : decision.reason === "rejected"
            ? undefined
            : `the approve request ended (${decision.reason})`;
      await this.#clearDelivery(id, pendingId, why);
      return;
    }
    let delivered = false;
    try {
      await this.#o.approvals.execute(decision, decision.action, () =>
        this.#lock.run(id, async () => {
          const current = await this.#o.jobs.get(id);
          if (current?.state !== "review" || current.delivery?.pending_approval !== pendingId) {
            throw new DeliveryRefusedError("the job changed after the approve request");
          }
          const { mode, delivery } = approvedDelivery(decision.action.params);
          const provider = current.provider ? this.#o.providers(current.provider) : undefined;
          let result: { summary: string; meta?: Readonly<Record<string, string>> } = {
            summary: "The work stays in its sandbox.",
          };
          if (mode !== null) {
            if (!provider?.deliver || !current.sandbox) {
              throw new DeliveryRefusedError(`provider ${current.provider} cannot deliver`);
            }
            result = await provider.deliver(current.sandbox as Sandbox, {
              mode,
              params: delivery,
              ...this.#scope(),
            });
          }
          await this.#applyTransition(id, "approved", {
            delivery: undefined,
            delivered: {
              mode,
              summary: result.summary,
              at: iso(this.#clock.now()),
              ...(result.meta ? { meta: { ...result.meta } } : {}),
            },
          });
          await this.#o.audit.record({
            actor: SYSTEM,
            action: "job.delivered",
            outcome: "ok",
            target: id,
            data: {
              mode,
              summary: result.summary,
              ...(result.meta ? { meta: { ...result.meta } } : {}),
            },
          });
          delivered = mode !== null;
        }),
      );
    } catch (err) {
      if (err instanceof ApprovalDeniedError && err.reason === "paused") {
        this.#deferred.set(id, { kind: "deliver", pendingId, approval: decision });
        if (!this.#o.approvals.paused && !this.#paused && !this.#closed) this.#retryDeferred();
        return;
      }
      const why =
        err instanceof ApprovalDeniedError
          ? `the approval could not be used (${err.reason}); approve again`
          : `could not deliver: ${errorMessage(err)}`;
      await this.#o.audit
        .record({
          actor: SYSTEM,
          action: "job.delivery_failed",
          outcome: "error",
          target: id,
          data: { error: why },
        })
        .catch((e: unknown) => this.#report(e));
      await this.#clearDelivery(id, pendingId, why);
      return;
    }
    // The work now lives where it was delivered; the sandbox is no longer needed.
    if (delivered) await this.#destroySandbox(id);
  }

  async #clearDelivery(id: string, pendingId: string, error: string | undefined): Promise<void> {
    await this.#lock.run(id, async () => {
      const job = await this.#o.jobs.get(id);
      if (job?.delivery?.pending_approval !== pendingId) return;
      await this.#o.jobs.update(id, { delivery: undefined, ...(error ? { error } : {}) });
    });
    this.#updated(id);
  }

  /** Re-queue an interrupted job; it resumes its agent session. */
  async resume(id: string, by: AuditActor = SYSTEM): Promise<void> {
    await this.#requireAi(by, "resume", id);
    await this.#transition(id, "queued", { next_prompt: CONTINUE_PROMPT, error: undefined }, by, [
      "interrupted",
    ]);
    this.#kick();
  }

  /** Throw away an interrupted job. */
  async discard(id: string, by: AuditActor = SYSTEM): Promise<void> {
    await this.#transition(id, "cancelled", {}, by, ["interrupted"]);
    await this.#destroySandbox(id);
  }

  /** From review: send the agent back with feedback, in the same session. */
  async requestChanges(id: string, feedback: string, by: AuditActor = SYSTEM): Promise<void> {
    if (feedback.trim().length === 0) throw new Error("feedback is required");
    await this.#requireAi(by, "request_changes", id);
    const before = await this.#o.jobs.get(id);
    await this.#transition(
      id,
      "queued",
      { next_prompt: feedback, error: undefined, delivery: undefined },
      by,
      ["review"],
    );
    // The owner's turn in the job's transcript, before the agent's answer to it.
    await this.#appendLog(id, this.#logFor(id), {
      kind: "feedback",
      at: iso(this.#clock.now()),
      text: feedback,
    });
    // The work is about to change: an approve request for it no longer applies.
    await this.#withdraw(before?.delivery?.pending_approval, by);
    this.#kick();
  }

  /**
   * The owner talks to the agent (the job chat). In review it is the same as
   * request changes. While the agent works, the message waits and the agent
   * continues with it, in the same session, when the current run ends,
   * instead of stopping for review. Returns which of the two happened.
   */
  async say(id: string, text: string, by: AuditActor = SYSTEM): Promise<"sent" | "queued"> {
    const message = text.trim();
    if (message.length === 0) throw new Error("a message is required");
    const job = await this.#o.jobs.get(id);
    if (!job) throw new NoSuchJobError(id);
    if (job.state === "review") {
      await this.requestChanges(id, message, by);
      return "sent";
    }
    await this.#requireAi(by, "say", id);
    await this.#lock.run(id, async () => {
      const current = await this.#o.jobs.get(id);
      if (!current) throw new NoSuchJobError(id);
      if (!WORKING.includes(current.state)) {
        throw new IllegalTransitionError(current.state, "running");
      }
      const pending = current.pending_messages ?? [];
      if (pending.length >= 20) throw new Error("too many messages are waiting for the agent");
      await this.#o.jobs.update(id, { pending_messages: [...pending, message] });
    });
    await this.#appendLog(id, this.#logFor(id), {
      kind: "feedback",
      at: iso(this.#clock.now()),
      text: message,
      queued: true,
    });
    await this.#o.audit.record({
      actor: by,
      action: "job.message_queued",
      outcome: "ok",
      target: id,
    });
    return "queued";
  }

  /** A run ended well: if the owner said something meanwhile, the agent goes on with it. */
  async #continueWithMessages(id: string): Promise<void> {
    const job = await this.#o.jobs.get(id);
    const pending = job?.pending_messages ?? [];
    if (job?.state !== "review" || pending.length === 0) return;
    await this.#transition(
      id,
      "queued",
      { next_prompt: pending.join("\n\n"), pending_messages: undefined },
      SYSTEM,
      ["review"],
    );
    this.#kick();
  }

  /** From review: drop the work and the sandbox. */
  async reject(id: string, by: AuditActor = SYSTEM): Promise<void> {
    const before = await this.#o.jobs.get(id);
    await this.#transition(id, "rejected", { delivery: undefined }, by, ["review"]);
    await this.#withdraw(before?.delivery?.pending_approval, by);
    await this.#destroySandbox(id);
  }

  /** Kill switch: no new jobs start, running agents stop and become interrupted. */
  async pause(): Promise<void> {
    this.#paused = true;
    await this.#interruptAll();
  }

  /** Lifts the kill switch. Interrupted jobs stay interrupted until resumed one by one. */
  unpause(): void {
    this.#paused = false;
    if (this.#closed) return;
    this.#retryDeferred();
    this.#kick();
  }

  #retryDeferred(): void {
    for (const [id, { kind, pendingId, approval }] of [...this.#deferred]) {
      this.#deferred.delete(id);
      this.#track(
        kind === "deliver"
          ? this.#decideDelivery(id, pendingId, approval)
          : this.#decide(id, pendingId, approval),
      );
    }
  }

  get paused(): boolean {
    return this.#paused;
  }

  /** Shutdown: stop running agents (they become interrupted) and stop the queue. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#interruptAll();
    await this.idle();
  }

  /** Resolves when no job is running and no background work is pending. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.#active.size > 0 || this.#background.size > 0) {
      await Promise.allSettled([
        ...[...this.#active.values()].map((a) => a.done),
        ...this.#background,
      ]);
    }
  }

  async #interruptAll(): Promise<void> {
    const running = [...this.#active.values()];
    for (const a of running) {
      if (a.stop === null) a.stop = "interrupt";
      a.controller.abort();
    }
    await Promise.allSettled(running.map((a) => a.done));
  }

  #aiEnabled(): boolean {
    return this.#o.aiEnabled ? this.#o.aiEnabled() : true;
  }

  /** Refuses before anything changes when AI is off, and records the refusal. */
  async #requireAi(by: AuditActor, step: string, id?: string): Promise<void> {
    if (this.#aiEnabled()) return;
    await this.#o.audit.record({
      actor: by,
      action: "job.refused",
      outcome: "denied",
      ...(id === undefined ? {} : { target: id }),
      data: { reason: "ai_disabled", step },
    });
    throw new AiDisabledError("an agent job");
  }

  #kick(): void {
    if (!this.#started || this.#paused || this.#closed) return;
    if (this.#kicking) {
      // A job may have been queued after the running pass read the list.
      this.#kickAgain = true;
      return;
    }
    this.#kicking = true;
    this.#track(
      (async () => {
        try {
          do {
            this.#kickAgain = false;
            const queued = await this.#o.jobs.list({ state: "queued" }, this.#invalid);
            for (const job of queued) {
              if (this.#active.size >= this.#concurrency || this.#paused || this.#closed) break;
              if (this.#active.has(job.id)) continue;
              this.#launch(job.id);
            }
          } while (this.#kickAgain && !this.#paused && !this.#closed);
        } finally {
          this.#kicking = false;
        }
      })(),
    );
  }

  #launch(id: string): void {
    const active: Active = {
      controller: new AbortController(),
      stop: null,
      done: Promise.resolve(),
    };
    this.#active.set(id, active);
    active.done = this.#runJob(id, active)
      .catch((err: unknown) => this.#rescue(id, active, err))
      .finally(() => {
        this.#active.delete(id);
        this.#kick();
      });
  }

  /** Something threw mid-run: never leave the job looking like it is still running. */
  async #rescue(id: string, active: Active, err: unknown): Promise<void> {
    this.#report(err);
    try {
      const job = await this.#o.jobs.get(id);
      if (job?.state !== "starting" && job?.state !== "running") return;
      if (active.stop === "cancel") {
        await this.#transition(id, "cancelled");
        await this.#destroySandbox(id);
      } else if (active.stop === "interrupt")
        await this.#transition(id, "interrupted", { error: errorMessage(err) });
      else await this.#transition(id, "failed", { error: errorMessage(err) });
    } catch (again) {
      this.#report(again);
    }
  }

  async #runJob(id: string, active: Active): Promise<void> {
    let job: Job;
    try {
      job = await this.#transition(id, "starting", {}, SYSTEM, ["queued"]);
    } catch (err) {
      // Cancelled between reading the queue and launching it.
      if (err instanceof IllegalTransitionError) return;
      throw err;
    }
    if (!this.#aiEnabled()) {
      // Queued before AI was turned off (config changed across a restart). Kept, not failed:
      // the owner can resume it once AI is on.
      await this.#transition(id, "interrupted", { error: new AiDisabledError("this job").message });
      return;
    }
    const provider = job.provider ? this.#o.providers(job.provider) : undefined;
    try {
      if (!provider)
        throw new Error(`no sandbox provider ${job.provider ?? "(none)"} in this workspace`);
      if (!job.sandbox) {
        const sandbox = await provider.create(
          {
            jobId: job.id,
            workspaceId: this.workspaceId,
            target: job.target,
            root: path.join(this.#o.internalDir, "sandboxes"),
            allowedRoots: [this.#o.workspaceRoot],
          },
          active.controller.signal,
        );
        job = await this.#o.jobs.update(id, { sandbox: toRecord(sandbox) });
      }
    } catch (err) {
      if (!active.stop) {
        await this.#transition(id, "failed", { error: errorMessage(err) });
        return;
      }
    }
    if (active.stop) {
      await this.#endStopped(id, active, {}, "stopped before the agent started");
      return;
    }
    const before = overrunBeforeRun(job);
    if (before) {
      await this.#limitHit(id, {}, before);
      return;
    }
    job = await this.#transition(id, "running");
    const sandbox = job.sandbox as Sandbox;
    await this.#o.audit.record({
      actor: SYSTEM,
      action: "agent.started",
      outcome: "info",
      target: id,
      refs: { inputs: [sandbox.path] },
      data: { resume: job.session_id ?? null },
    });
    const log = this.#logFor(id);
    const startedAt = this.#clock.now();
    const remaining =
      job.budget.max_cost_usd === undefined
        ? undefined
        : Math.max(MIN_RUN_BUDGET_USD, job.budget.max_cost_usd - job.cost_total_usd);
    let end: Finished | null = null;
    let runnerError: string | null = null;
    try {
      const events = this.#o.runner.run(
        {
          cwd: sandbox.path,
          prompt: job.next_prompt ?? job.instructions,
          ...(job.session_id ? { resumeSessionId: job.session_id } : {}),
          ...(job.model ? { model: job.model } : {}),
          ...(remaining !== undefined ? { maxBudgetUsd: remaining } : {}),
          ...(job.budget.max_wall_ms !== undefined ? { timeoutMs: job.budget.max_wall_ms } : {}),
          ...(this.#o.allowedTools ? { allowedTools: this.#o.allowedTools } : {}),
        },
        active.controller.signal,
      );
      for await (const event of events) {
        await this.#appendLog(id, log, event);
        if (event.kind === "started" && event.session_id) {
          await this.#o.jobs.update(id, { session_id: event.session_id });
        }
        if (event.kind === "finished") end = event;
      }
    } catch (err) {
      // The runner contract says it never throws; if one does, the job fails with the reason logged.
      runnerError = `agent runner failed: ${errorMessage(err)}`;
      await this.#appendLog(id, log, {
        kind: "runner_error",
        at: iso(this.#clock.now()),
        message: runnerError,
      });
    }
    const finished = end as Finished | null;
    const current = (await this.#o.jobs.get(id)) as Job;
    const runTokens = finished?.tokens ? finished.tokens.input + finished.tokens.output : 0;
    const costTotal = current.cost_total_usd + (finished?.cost_usd ?? 0);
    const summary: JobPatch = {
      next_prompt: undefined,
      ...(finished?.session_id ? { session_id: finished.session_id } : {}),
      cost_total_usd: costTotal,
      tokens_total: current.tokens_total + runTokens,
      last_run: {
        outcome: finished?.outcome ?? "crashed",
        finished_at: iso(this.#clock.now()),
        cost_usd: finished?.cost_usd ?? null,
        turns: finished?.turns ?? null,
        result: finished?.result ?? null,
        errors: runnerError ? [runnerError] : (finished?.errors ?? []),
      },
    };
    await this.#o.audit.record({
      actor: SYSTEM,
      action: "agent.stopped",
      outcome: finished?.outcome === "success" ? "ok" : "error",
      target: id,
      data: { outcome: finished?.outcome ?? "crashed", cost_usd: finished?.cost_usd ?? null },
    });

    if (active.stop) {
      await this.#endStopped(id, active, summary, "stopped by the kill switch or shutdown");
      return;
    }
    switch (finished?.outcome) {
      case "success": {
        // Changes first: the file limit counts the agent's work, not what tests leave behind.
        const changes = await this.#changes(provider as SandboxProvider, sandbox);
        await this.#o.audit.record({
          actor: SYSTEM,
          action: "sandbox.changes",
          outcome: "info",
          target: id,
          refs: { inputs: [sandbox.path] },
          data: changes ?? { error: "could not read the changes" },
        });
        const tested = await this.#runTests(id, current, sandbox, active, log);
        const filesChanged: JobPatch = {
          ...(changes ? { changes } : {}),
          ...(tested ? { test_run: tested } : {}),
        };
        if (active.stop) {
          await this.#endStopped(
            id,
            active,
            { ...summary, ...filesChanged },
            "stopped while its tests ran",
          );
          return;
        }
        const max = current.budget.max_files_changed;
        if (max !== undefined && changes === null) {
          // Cannot prove the file limit held: ask rather than pass it silently.
          await this.#limitHit(
            id,
            { ...summary, ...filesChanged },
            {
              limit: "max_files_changed",
              used: null,
              allowed: max,
            },
          );
        } else if (max !== undefined && changes !== null && changes.files > max) {
          await this.#limitHit(
            id,
            { ...summary, ...filesChanged },
            { limit: "max_files_changed", used: changes.files, allowed: max },
          );
        } else {
          await this.#transition(id, "review", { ...summary, ...filesChanged });
          await this.#continueWithMessages(id);
        }
        return;
      }
      case "max_budget":
        await this.#limitHit(id, summary, {
          limit: "max_cost_usd",
          used: costTotal,
          allowed: current.budget.max_cost_usd ?? null,
        });
        return;
      case "max_turns":
        await this.#limitHit(id, summary, {
          limit: "max_turns",
          used: finished.turns,
          allowed: null,
        });
        return;
      case "timed_out":
        await this.#limitHit(id, summary, {
          limit: "max_wall_ms",
          used: this.#clock.now() - startedAt,
          allowed: current.budget.max_wall_ms ?? null,
        });
        return;
      default:
        await this.#transition(id, "failed", {
          ...summary,
          error:
            runnerError ??
            finished?.errors[0] ??
            finished?.result ??
            `agent ${finished?.outcome ?? "ended without a result"}`,
        });
    }
  }

  /**
   * The job's test command, run in its sandbox after a successful agent run.
   * Null when none is set. Output goes to the job log; the record keeps the summary.
   */
  async #runTests(
    id: string,
    job: Job,
    sandbox: Sandbox,
    active: Active,
    log: JsonlLog<typeof logEntrySchema>,
  ): Promise<NonNullable<Job["test_run"]> | null> {
    const command = job.test_command ?? this.#o.testCommand;
    if (!command || command.length === 0 || active.stop) return null;
    await this.#appendLog(id, log, {
      kind: "test_started",
      at: iso(this.#clock.now()),
      command: [...command],
    });
    const result: TestRunResult = await runTests(command, {
      cwd: sandbox.path,
      env: sandboxEnv(this.#o.testEnv ?? process.env),
      timeoutMs: this.#o.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
      signal: active.controller.signal,
      clock: this.#clock,
    });
    const { aborted, stdout, stderr, truncated, ...summary } = result;
    const record = { ...summary, finished_at: iso(this.#clock.now()) };
    await this.#appendLog(id, log, {
      kind: "test_finished",
      at: record.finished_at,
      ...summary,
      aborted,
      stdout,
      stderr,
      truncated,
    });
    await this.#o.audit.record({
      actor: SYSTEM,
      action: "sandbox.tests",
      outcome: aborted ? "info" : auditOutcome[result.outcome],
      target: id,
      refs: { inputs: [sandbox.path] },
      data: {
        command: summary.command,
        outcome: aborted ? "stopped" : summary.outcome,
        exit_code: summary.exit_code,
      },
    });
    // Stopped by cancel or the kill switch: not a result, and the job is not going to review.
    return aborted ? null : record;
  }

  async #endStopped(id: string, active: Active, patch: JobPatch, reason: string): Promise<void> {
    if (active.stop === "cancel") {
      await this.#transition(id, "cancelled", patch);
      await this.#destroySandbox(id);
    } else {
      await this.#transition(id, "interrupted", { ...patch, error: reason });
    }
  }

  async #changes(
    provider: SandboxProvider,
    sandbox: Sandbox,
  ): Promise<{ files: number; additions: number; deletions: number } | null> {
    try {
      const diff = await provider.diff(sandbox, { maxPatchBytes: MAX_PATCH_BYTES });
      return {
        files: diff.files.length,
        additions: diff.files.reduce((n, f) => n + (f.additions ?? 0), 0),
        deletions: diff.files.reduce((n, f) => n + (f.deletions ?? 0), 0),
      };
    } catch (err) {
      this.#report(err);
      return null;
    }
  }

  /** F1 AC3: never continue silently. Park the job and ask the owner. */
  async #limitHit(id: string, summary: JobPatch, overrun: Overrun): Promise<void> {
    await this.#transition(id, "needs_input", { ...summary, limit_hit: overrun });
    await this.#askToContinue(id);
  }

  async #askToContinue(id: string): Promise<void> {
    const job = await this.#o.jobs.get(id);
    if (job?.state !== "needs_input" || !job.limit_hit || job.pending_approval) return;
    const { limit, used, allowed } = job.limit_hit;
    // The file limit is checked once the agent has finished; the others stop or precede a run.
    const after = limit === "max_files_changed";
    const pending = await this.#o.approvals.submit({
      title: `Let "${job.title}" go past its ${limitLabel(limit)}`,
      summary:
        `Used ${used ?? "unknown"}, limit ${allowed ?? "none set"}. ` +
        (after
          ? "The agent has finished. Approving raises the limit and moves the job to review."
          : "Approving raises the limit and resumes the agent. Rejecting moves the job to review with the work so far."),
      action: { type: "job.continue", target: `job:${id}`, params: { limit, used, allowed } },
      requested_by: SYSTEM,
      source: "jobs",
    });
    await this.#o.jobs.update(id, { pending_approval: pending.id });
    this.#watch(id, pending.id);
  }

  #watch(id: string, pendingId: string): void {
    if (this.#watching.has(pendingId)) return;
    this.#watching.add(pendingId);
    // Not tracked by idle(): it waits on a person, possibly for days.
    void (async () => {
      try {
        const decision = await this.#o.approvals.awaitDecision(pendingId).catch((err: unknown) => {
          // Decided before a restart: the approval object is gone with the old process.
          if (err instanceof NotPendingError) return null;
          throw err;
        });
        if (this.#closed) return;
        await this.#decide(id, pendingId, decision);
      } finally {
        this.#watching.delete(pendingId);
      }
    })().catch((err: unknown) => this.#report(err));
  }

  async #decide(id: string, pendingId: string, decision: Decision | null): Promise<void> {
    const job = await this.#o.jobs.get(id);
    if (job?.state !== "needs_input" || job.pending_approval !== pendingId) return;
    if (decision?.kind !== "approval") {
      await this.#transition(id, "review", {
        pending_approval: undefined,
        ...(decision === null
          ? { error: "the continue request was decided before a restart" }
          : {}),
      });
      return;
    }
    try {
      await this.#o.approvals.execute(decision, decision.action, async () => {
        const raised: JobPatch = {
          pending_approval: undefined,
          limit_hit: undefined,
          budget: raise(job),
        };
        if (job.limit_hit?.limit === "max_files_changed") {
          await this.#transition(id, "review", raised, SYSTEM, ["needs_input"]);
        } else {
          await this.#transition(
            id,
            "queued",
            { ...raised, next_prompt: CONTINUE_PROMPT },
            SYSTEM,
            ["needs_input"],
          );
        }
      });
    } catch (err) {
      if (err instanceof ApprovalDeniedError && err.reason === "paused") {
        // Kill switch on: hold the owner's approval and use it when it is lifted.
        this.#deferred.set(id, { kind: "continue", pendingId, approval: decision });
        // It may have been lifted while this was being denied.
        if (!this.#o.approvals.paused && !this.#paused && !this.#closed) this.#retryDeferred();
        return;
      }
      if (err instanceof ApprovalDeniedError) {
        await this.#transition(id, "review", {
          pending_approval: undefined,
          error: `the approval to continue could not be used (${err.reason})`,
        });
        return;
      }
      if (err instanceof IllegalTransitionError) return;
      throw err;
    }
    this.#kick();
  }

  async #transition(
    id: string,
    to: JobState,
    patch: JobPatch = {},
    by: AuditActor = SYSTEM,
    onlyFrom?: readonly JobState[],
  ): Promise<Job> {
    return this.#lock.run(id, () => this.#applyTransition(id, to, patch, by, onlyFrom));
  }

  /** The transition itself. Callers hold the job's lock. */
  async #applyTransition(
    id: string,
    to: JobState,
    patch: JobPatch = {},
    by: AuditActor = SYSTEM,
    onlyFrom?: readonly JobState[],
  ): Promise<Job> {
    const job = await this.#o.jobs.get(id);
    if (!job) throw new NoSuchJobError(id);
    if (onlyFrom && !onlyFrom.includes(job.state)) throw new IllegalTransitionError(job.state, to);
    assertTransition(job.state, to);
    const updated = await this.#o.jobs.update(id, { ...patch, state: to });
    await this.#o.audit.record({
      actor: by,
      action: "job.transition",
      outcome: "info",
      target: id,
      data: { from: job.state, to },
    });
    if (this.#bus) {
      this.#bus
        .publish(jobStateTopic, { job_id: id, from: job.state, to })
        .catch((e: unknown) => this.#report(e));
    }
    return updated;
  }

  async #destroySandbox(id: string): Promise<void> {
    const job = await this.#o.jobs.get(id);
    if (!job?.sandbox) return;
    const provider = job.provider ? this.#o.providers(job.provider) : undefined;
    if (!provider) {
      this.#report(
        new Error(`cannot remove the sandbox of job ${id}: provider ${job.provider} is not loaded`),
      );
      return;
    }
    try {
      await provider.destroy(job.sandbox as Sandbox);
      await this.#o.jobs.update(id, { sandbox: undefined });
      await this.#o.audit.record({
        actor: SYSTEM,
        action: "sandbox.destroyed",
        outcome: "ok",
        target: id,
        refs: { inputs: [job.sandbox.path] },
      });
    } catch (err) {
      this.#report(err);
    }
  }

  /** Appends to the job's log and tells listeners. A failed write is reported, never thrown. */
  async #appendLog(
    id: string,
    log: JsonlLog<typeof logEntrySchema>,
    entry: z.input<typeof logEntrySchema>,
  ): Promise<void> {
    let saved: JobLogEntry;
    try {
      saved = await log.append(entry);
    } catch (err) {
      this.#report(err);
      return;
    }
    this.#bus
      ?.publish(jobLogTopic, { job_id: id, entry: saved })
      .catch((e: unknown) => this.#report(e));
  }

  #logFor(id: string): JsonlLog<typeof logEntrySchema> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error(`invalid job id: ${id}`);
    return new JsonlLog(path.join(this.#o.internalDir, "job-logs", `${id}.jsonl`), logEntrySchema, {
      clock: this.#clock,
    });
  }

  /** A record the queue cannot read is reported once and left alone. */
  readonly #invalid = (id: string, err: unknown): void => {
    if (this.#reportedInvalid.has(id)) return;
    this.#reportedInvalid.add(id);
    this.#report(err);
  };

  #track(p: Promise<unknown>): void {
    const tracked = p.catch((err: unknown) => this.#report(err));
    this.#background.add(tracked);
    void tracked.finally(() => this.#background.delete(tracked));
  }

  #requireOpen(): void {
    if (!this.#started) throw new Error("call start() first");
    if (this.#closed) throw new Error("job manager is closed");
  }

  #report(err: unknown): void {
    try {
      this.#onError(err);
    } catch {
      // A throwing reporter must not break the queue.
    }
  }
}

/** Limits that are already used up before a run starts (request changes, continue). */
function overrunBeforeRun(job: Job): Overrun | null {
  const cost = job.budget.max_cost_usd;
  if (cost !== undefined && cost - job.cost_total_usd < MIN_RUN_BUDGET_USD) {
    return { limit: "max_cost_usd", used: job.cost_total_usd, allowed: cost };
  }
  const tokens = job.budget.max_tokens;
  if (tokens !== undefined && job.tokens_total >= tokens) {
    return { limit: "max_tokens", used: job.tokens_total, allowed: tokens };
  }
  return null;
}

/** The delivery the owner approved, read back from the approved action only. */
function approvedDelivery(params: Readonly<Record<string, unknown>>): {
  mode: string | null;
  delivery: Record<string, string>;
} {
  const mode = params.mode;
  const raw = params.delivery;
  if (mode !== null && typeof mode !== "string")
    throw new DeliveryRefusedError("malformed approval");
  if (typeof raw !== "object" || raw === null) throw new DeliveryRefusedError("malformed approval");
  const delivery: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") throw new DeliveryRefusedError("malformed approval");
    delivery[k] = v;
  }
  return { mode, delivery };
}

function toRecord(s: Sandbox): NonNullable<Job["sandbox"]> {
  return {
    provider: s.provider,
    path: s.path,
    created_at: s.created_at,
    ...(s.meta ? { meta: { ...s.meta } } : {}),
  };
}

/**
 * Raises the limit that was hit: double it, and for totals (cost, tokens)
 * leave at least the original allowance on top of what is already used.
 */
export function raise(job: Pick<Job, "budget" | "limit_hit">): Job["budget"] {
  const b = { ...job.budget };
  const hit = job.limit_hit;
  if (!hit) return b;
  const used = hit.used ?? 0;
  switch (hit.limit) {
    case "max_cost_usd":
      if (b.max_cost_usd !== undefined)
        b.max_cost_usd = roundCents(Math.max(b.max_cost_usd * 2, used + b.max_cost_usd));
      break;
    case "max_tokens":
      if (b.max_tokens !== undefined)
        b.max_tokens = Math.max(b.max_tokens * 2, used + b.max_tokens);
      break;
    case "max_files_changed":
      if (b.max_files_changed !== undefined)
        b.max_files_changed = Math.max(b.max_files_changed * 2, used);
      break;
    case "max_wall_ms":
      if (b.max_wall_ms !== undefined) b.max_wall_ms *= 2;
      break;
    case "max_turns":
      // Not a job budget: each run gets the CLI's own turn allowance again.
      break;
  }
  return b;
}

/** A failing test is information about the work, not a DeskOS error; a test that cannot start is. */
const auditOutcome = { passed: "ok", failed: "info", timed_out: "info", error: "error" } as const;

function roundCents(n: number): number {
  return Math.round(n * 100) / 100;
}

function limitLabel(limit: JobLimit): string {
  switch (limit) {
    case "max_cost_usd":
      return "cost limit";
    case "max_wall_ms":
      return "time limit";
    case "max_files_changed":
      return "file change limit";
    case "max_tokens":
      return "token limit";
    case "max_turns":
      return "turn limit";
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}
