import { HIDDEN, MAX_TEXT_CHARS, MAX_TITLE_CHARS, OPEN_PULL } from "@deskos/connector-github";
import {
  type AuditActor,
  type Clock,
  type ConnectorHost,
  ConnectorRequests,
  type ConnectorRequestsOptions,
  type EventBus,
  type Job,
  type JobRepository,
  jobStateTopic,
  jobUpdatedTopic,
  KeyedLock,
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

export interface JobPullRequestsOptions extends Omit<ConnectorRequestsOptions, "source"> {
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
    this.#requests = new ConnectorRequests({ ...opts, source: PULL_REQUEST_SOURCE });
    this.#clock = opts.clock ?? systemClock;
    this.#bus = opts.bus.forWorkspace(opts.workspaceId);
    this.#onError = opts.onError ?? (() => {});
  }

  /** Also asks for jobs that were pushed just before DeskOS stopped. Call before jobs start. */
  async start(): Promise<void> {
    this.#requests.start();
    this.#subscription = this.#bus.subscribe(jobStateTopic, (event) => {
      if (event.payload.to === "approved") this.#follow(event.payload.job_id);
    });
    // The job manager reports records that cannot be read.
    for (const job of await this.#o.jobs.list({ state: "approved" }, () => {})) {
      this.#follow(job.id);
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
    const work = this.#lock
      .run(id, () => this.#ask(id))
      .catch((err: unknown) => this.#onError(err))
      .finally(() => this.#work.delete(work));
    this.#work.add(work);
  }

  async #ask(id: string): Promise<void> {
    const job = await this.#o.jobs.get(id);
    if (job?.state !== "approved" || job.follow_up) return;
    const { destination, branch, pushed, into } = job.delivered?.meta ?? {};
    if (!destination || !branch || !pushed || !into) return;
    const target = this.#o.targets.get(destination.toLowerCase());
    // Turned off since the push. Asked at a later start if it is turned on again.
    if (!target) return;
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
          title: `Open a pull request for "${job.title}"`,
          connector: target.connector,
          type: OPEN_PULL,
          target: target.repository,
          params: { ...pullText(job), head: branch, commit: pushed, base: into },
          by: SYSTEM,
        }));
      request = pending.id;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      error = `${branch} was pushed, but DeskOS could not prepare a pull request for it: ${why}. You can open one on GitHub.`;
      this.#onError(err);
    }
    await this.#o.jobs.update(id, {
      follow_up: { request, at: new Date(this.#clock.now()).toISOString() },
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
    redactSecrets(text.replace(new RegExp(HIDDEN, "gu"), "")).text.trim();
  return {
    title: cut(clean(job.title).replace(/\s+/g, " "), MAX_TITLE_CHARS),
    text: cut(clean(job.last_run?.result ?? ""), MAX_TEXT_CHARS),
  };
}

/** Never leaves half of a character behind. */
function cut(text: string, max: number): string {
  return text.slice(0, max).replace(/[\ud800-\udbff]$/, "");
}
