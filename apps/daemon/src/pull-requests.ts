import { MAX_TEXT_CHARS, MAX_TITLE_CHARS, OPEN_PULL } from "@deskos/connector-github";
import {
  type AuditActor,
  type Clock,
  type ConnectorHost,
  ConnectorRequests,
  type ConnectorRequestsOptions,
  type DeliveryMode,
  type EventBus,
  HIDDEN_CHARACTERS,
  type Job,
  type JobRepository,
  jobStateTopic,
  jobUpdatedTopic,
  KeyedLock,
  type RequestEnd,
  redactSecrets,
  type Subscription,
  systemClock,
  type WorkspaceBus,
} from "@deskos/core";
import { type ConnectorEntry, githubSchema } from "./connectors.ts";

/** Requests to open a pull request for a job's pushed branch carry this source. */
export const PULL_REQUEST_SOURCE = "pull-requests";

const SYSTEM: AuditActor = Object.freeze({ type: "system", id: PULL_REQUEST_SOURCE });
const HOST = "github.com";
const MAX_REASON_CHARS = 500;
const MAX_ADDRESS_CHARS = 2000;

interface PullTarget {
  connector: string;
  /** As written in the config. */
  repository: string;
}

/** Where this workspace may push work and open a pull request for it, by `github.com/owner/name`. */
export function pullTargets(
  entries: readonly ConnectorEntry[],
  connectors: ConnectorHost,
): ReadonlyMap<string, PullTarget> {
  const targets = new Map<string, PullTarget>();
  for (const entry of entries) {
    const config = connectors.get(entry.id)?.config;
    if (entry.provider !== "github" || !config?.enabled) continue;
    const { capabilities, act_types: types } = config;
    // Without drafts there is nothing to show the owner.
    if (!capabilities.includes("draft") || !capabilities.includes("act")) continue;
    if (!types.includes(OPEN_PULL)) continue;
    for (const repository of githubSchema.parse(entry).repositories) {
      const place = `${HOST}/${repository}`.toLowerCase();
      if (!targets.has(place)) targets.set(place, { connector: entry.id, repository });
    }
  }
  return targets;
}

export interface JobPullRequestsOptions extends Omit<ConnectorRequestsOptions, "source" | "onEnd"> {
  workspaceId: string;
  targets: ReadonlyMap<string, PullTarget>;
  jobs: JobRepository;
  bus: EventBus;
  clock?: Clock;
}

/**
 * After a job's branch was pushed to GitHub, asks the owner to approve a pull
 * request for exactly the pushed commit. Design: DECISIONS.md "The pull
 * request after a push (M4-T06, part 3b-2)".
 */
export class JobPullRequests {
  /** Places jobs may be pushed to. */
  readonly destinations: readonly string[];
  readonly #o: JobPullRequestsOptions;
  readonly #requests: ConnectorRequests;
  readonly #clock: Clock;
  readonly #bus: WorkspaceBus;
  readonly #lock = new KeyedLock();
  readonly #work = new Set<Promise<void>>();
  readonly #onError: (err: unknown) => void;
  #subscription: Subscription | null = null;

  constructor(opts: JobPullRequestsOptions) {
    this.#o = opts;
    this.destinations = [...opts.targets.keys()];
    this.#requests = new ConnectorRequests({
      ...opts,
      source: PULL_REQUEST_SOURCE,
      onEnd: (request, end) => this.#track(() => this.#ended(request.id, end)),
    });
    this.#clock = opts.clock ?? systemClock;
    this.#bus = opts.bus.forWorkspace(opts.workspaceId);
    this.#onError = opts.onError ?? (() => {});
  }

  /** What approving with this mode leads to after the delivery, as a sentence. Null: nothing. */
  next(mode: DeliveryMode): string | null {
    return mode.destination !== undefined && this.#o.targets.has(mode.destination.toLowerCase())
      ? "After that, a second request in Approvals asks to open a pull request."
      : null;
  }

  /**
   * Also asks for jobs that were pushed just before DeskOS stopped, and notes
   * how requests ended that it stopped before noting. Call before jobs start.
   */
  async start(): Promise<void> {
    this.#requests.start();
    this.#subscription = this.#bus.subscribe(jobStateTopic, (event) => {
      if (event.payload.to === "approved") this.#follow(event.payload.job_id);
    });
    // The job manager reports records that cannot be read.
    for (const job of await this.#o.jobs.list({ state: "approved" }, () => {})) {
      this.#follow(job.id);
      const { request, result } = job.follow_up ?? {};
      if (request && !result) void this.#track(() => this.#catchUp(job, request));
    }
  }

  blocked: ConnectorRequests["blocked"] = (request) => this.#requests.blocked(request);

  /** Call after the job manager closed: its last delivery may still need a request. */
  async close(): Promise<void> {
    this.#subscription?.unsubscribe();
    await Promise.all(this.#work);
    this.#requests.close();
  }

  #follow(id: string): void {
    void this.#track(() => this.#lock.run(id, () => this.#ask(id)));
  }

  /** `close` waits for it. Never rejects. */
  #track(run: () => Promise<void>): Promise<void> {
    const work = run()
      .catch((err: unknown) => this.#onError(err))
      .finally(() => this.#work.delete(work));
    this.#work.add(work);
    return work;
  }

  async #ended(request: string, end: RequestEnd): Promise<void> {
    // The job may not name the request yet. This call is not in the set itself.
    await Promise.all(this.#work);
    const jobs = await this.#o.jobs.list({ state: "approved" }, () => {});
    const job = jobs.find((j) => j.follow_up?.request === request);
    if (job) await this.#note(job, end);
  }

  /** Writes on the job how its request ended. */
  async #note(job: Job, end: RequestEnd): Promise<void> {
    if (!job.follow_up || job.follow_up.result) return;
    const url = end.kind === "sent" ? webAddress(end.result.data?.url) : null;
    const reason = "reason" in end ? end.reason.slice(0, MAX_REASON_CHARS) : "";
    await this.#o.jobs.update(job.id, {
      follow_up: {
        ...job.follow_up,
        result: {
          kind: end.kind,
          at: new Date(this.#clock.now()).toISOString(),
          ...(reason ? { reason } : {}),
          ...(url ? { url } : {}),
        },
      },
    });
    await this.#bus.publish(jobUpdatedTopic, { job_id: job.id });
  }

  /** After a start: a request that no longer waits, on a job that does not say how it ended. */
  async #catchUp(job: Job, request: string): Promise<void> {
    if (this.#requests.pending().some((p) => p.id === request)) return;
    const unsent = this.#o.unsent.list().find((u) => u.id === request);
    if (unsent) {
      const kind = unsent.state === "failed" ? "failed" : "uncertain";
      return this.#note(job, { kind, reason: unsent.reason });
    }
    // It may have expired while DeskOS was off: the inbox still knows that.
    const decision = await this.#o.approvals.awaitDecision(request).catch(() => null);
    return this.#note(
      job,
      decision?.kind === "rejection" && decision.reason === "expired"
        ? { kind: "expired" }
        : { kind: "uncertain", reason: "DeskOS stopped before it noted how this ended" },
    );
  }

  async #ask(id: string): Promise<void> {
    const job = await this.#o.jobs.get(id);
    if (job?.state !== "approved" || job.follow_up) return;
    const { destination, branch, pushed, into } = job.delivered?.meta ?? {};
    if (!destination || !branch || !pushed || !into) return;
    const target = this.#o.targets.get(destination.toLowerCase());
    // Turned off since the push. Asked at a later start if it is turned on again.
    if (!target) return;
    let title = `Open a pull request for "${job.title}"`;
    let request: string | null = null;
    let error: string | undefined;
    try {
      // DeskOS may have stopped after asking and before writing it down.
      const asked = this.#requests
        .pending()
        .find((p) => p.action.params.head === branch && p.action.params.commit === pushed);
      const pending =
        asked ??
        (await this.#requests.submit({
          title,
          connector: target.connector,
          type: OPEN_PULL,
          target: target.repository,
          params: { ...pullText(job), head: branch, commit: pushed, base: into },
          by: SYSTEM,
        }));
      request = pending.id;
      title = pending.title;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      error = `${branch} was pushed, but DeskOS could not prepare a pull request for it: ${why}. You can open one on GitHub.`;
      this.#onError(err);
    }
    await this.#o.jobs.update(id, {
      follow_up: { request, title, at: new Date(this.#clock.now()).toISOString() },
      ...(error === undefined ? {} : { error }),
    });
    await this.#bus.publish(jobUpdatedTopic, { job_id: id });
  }
}

/**
 * Title and description, made from the job. The description is what the agent
 * said it did: untrusted, so the owner reviews it word for word before it is
 * sent. Likely secrets and characters the review screen cannot show are taken out.
 */
export function pullText(job: Pick<Job, "title" | "last_run">): { title: string; text: string } {
  const clean = (text: string) =>
    redactSecrets(text.replace(new RegExp(HIDDEN_CHARACTERS, "gu"), "")).text.trim();
  return {
    title: cut(clean(job.title).replace(/\s+/g, " "), MAX_TITLE_CHARS),
    text: cut(clean(job.last_run?.result ?? ""), MAX_TEXT_CHARS),
  };
}

/** An address the job page may link to. */
function webAddress(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_ADDRESS_CHARS) return null;
  const url = URL.parse(value);
  return url?.protocol === "https:" ? url.href : null;
}

/** Never leaves half of a character behind. */
function cut(text: string, max: number): string {
  return text.slice(0, max).replace(/[\ud800-\udbff]$/, "");
}
