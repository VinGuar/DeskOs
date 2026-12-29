import type { ConnectorHost, ConnectorInfo, ConnectorSync, Scheduler } from "@deskos/core";
import { z } from "zod";

const KIND = "connector.sync";
const PURGE_KIND = "connector.purge";
const PURGE_TASK = "connector-purge";
const DAY = 24 * 60 * 60_000;
const SOURCE = "connectors";
const MINUTE = 60_000;
/** One sync reads at most 50 pages, and the host gives each a minute. */
const TIMEOUT_MS = 60 * MINUTE;

/** Minutes from one sync to the next, by provider. */
const EVERY: ReadonlyMap<string, number> = new Map([
  ["folder", 5],
  ["google", 5],
  ["mail-files", 5],
  ["microsoft", 5],
  // A quiet round is some 6 requests per repository, and there can be 20.
  ["github", 10],
  // A round is a request per conversation: minutes, when there are many.
  ["slack", 10],
  // The whole calendar is downloaded each time.
  ["ics", 30],
  // Starts somebody's program and calls every tool listed in the config.
  ["mcp", 30],
  // Pastes are synced when they are added or removed.
  ["paste", 60],
]);
const EVERY_OTHER = 15;

export interface SyncScheduleOptions {
  connectors: ConnectorHost;
  sync: ConnectorSync;
  scheduler: Scheduler;
  /** Whether what one sync left is read at once. Otherwise it waits for the next one. */
  hurries: (id: string) => boolean;
  /** Once a day, what somebody wrote is deleted from items older than this (SPEC 9.8). */
  rawForMs: number;
  /** After a purge that changed anything. */
  onPurged: (id: string, items: number) => Promise<void>;
  onError: (err: unknown) => void;
}

/**
 * When a workspace's connectors are synced: each on its own interval, and at
 * once when the owner connected it. All runs are the scheduler's, so the kill
 * switch stops them. Design: DECISIONS.md "Syncs on a schedule (M4-T07, part 2)".
 */
export class SyncSchedule {
  readonly #opts: SyncScheduleOptions;
  /** The next sync of these does not sit out the wait after a failure. */
  readonly #atOnce = new Set<string>();
  readonly #running = new Set<Promise<void>>();

  constructor(opts: SyncScheduleOptions) {
    this.#opts = opts;
  }

  /** Schedules every connector that may be read, and drops the schedules of all others. */
  async start(): Promise<void> {
    const { connectors, scheduler, onError } = this.#opts;
    const wanted = connectors.list().filter(isRead);
    const ids = new Set(wanted.map(({ id }) => taskId(id)));
    for (const task of scheduler.list()) {
      if (task.kind === KIND && !ids.has(task.id)) await scheduler.remove(task.id).catch(onError);
    }
    scheduler.register({
      kind: KIND,
      payload: z.object({ connector: z.string() }),
      timeoutMs: TIMEOUT_MS,
      // Goes on from the last page that was stored.
      onInterrupt: "rerun",
      run: ({ payload, signal }) => this.#track(this.#run(payload.connector, signal)),
    });
    scheduler.register({
      kind: PURGE_KIND,
      payload: z.object({}),
      timeoutMs: TIMEOUT_MS,
      onInterrupt: "rerun",
      run: ({ signal }) => this.#track(this.#purge(signal)),
    });
    // Without connectors there are no items: those of removed ones went when the workspace opened.
    if (connectors.list().length === 0) {
      if (scheduler.get(PURGE_TASK)) await scheduler.remove(PURGE_TASK).catch(onError);
    } else {
      await scheduler
        .upsert({
          id: PURGE_TASK,
          kind: PURGE_KIND,
          source: SOURCE,
          trigger: { type: "interval", every_ms: DAY },
          payload: {},
        })
        .catch(onError);
    }
    for (const { id, provider } of wanted) {
      const every_ms = (EVERY.get(provider) ?? EVERY_OTHER) * MINUTE;
      await scheduler
        .upsert({
          id: taskId(id),
          kind: KIND,
          source: SOURCE,
          trigger: { type: "interval", every_ms },
          payload: { connector: id },
        })
        .catch(onError);
    }
  }

  /**
   * Syncs a connector as soon as possible: after a run that is going on, or
   * once the kill switch is off. False, and nothing happens, for one that has
   * no schedule.
   */
  async soon(id: string): Promise<boolean> {
    if (!this.#opts.scheduler.get(taskId(id))) return false;
    this.#atOnce.add(id);
    await this.#again(id);
    return true;
  }

  /** Minutes from one sync to the next. Null: this connector is not read by itself. */
  everyMinutes(id: string): number | null {
    const trigger = this.#opts.scheduler.get(taskId(id))?.trigger;
    return trigger?.type === "interval" ? trigger.every_ms / MINUTE : null;
  }

  /** When the source is asked next. Runs before `notBefore` (the wait after a failure) do not ask it. */
  nextAt(id: string, notBefore: string | null): string | null {
    const next = this.#opts.scheduler.get(taskId(id))?.next_run_at;
    const every = (this.everyMinutes(id) ?? 0) * MINUTE;
    if (!next || every === 0) return null;
    const at = Date.parse(next);
    const wait = notBefore === null ? 0 : Math.max(0, Date.parse(notBefore) - at);
    return new Date(at + Math.ceil(wait / every) * every).toISOString();
  }

  /** Resolves when no sync runs. */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.#running]);
  }

  /** Purges every connector that has items, configured or not. Also the ones not read. */
  async #purge(signal: AbortSignal): Promise<void> {
    const { sync, rawForMs, onPurged, onError } = this.#opts;
    for (const id of await sync.known()) {
      if (signal.aborted) throw new Error("the purge was stopped");
      try {
        const items = await sync.purge(id, rawForMs);
        if (items > 0) await onPurged(id, items);
      } catch (err) {
        onError(err);
      }
    }
  }

  async #run(id: string, signal: AbortSignal): Promise<void> {
    const now = this.#atOnce.delete(id);
    // A failure is a result: the engine keeps it, and how long to wait.
    const { outcome } = await this.#opts.sync.sync(id, { signal, now });
    if (outcome === "stopped" && signal.aborted) {
      if (now) this.#atOnce.add(id);
      // So that the scheduler knows it was cut off.
      throw new Error("the sync was stopped");
    }
    if (outcome === "more" && this.#opts.hurries(id)) await this.#again(id);
    if (outcome === "ok") await this.#check(id, signal);
  }

  /**
   * A read that worked says "ok" and no more. Only the connector knows what it
   * had to leave out, such as one folder it may not open.
   */
  async #check(id: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    let onAbort = () => {};
    // The kill switch waits for this run, and a source can take a minute to answer.
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const checked = this.#opts.connectors.checkHealth(id).then(() => {}, this.#opts.onError);
    await Promise.race([checked, aborted]);
    signal.removeEventListener("abort", onAbort);
  }

  async #again(id: string): Promise<void> {
    await this.#opts.scheduler
      .runNow(taskId(id), { afterRun: true })
      .catch((err: unknown) => this.#opts.onError(err));
  }

  #track(run: Promise<void>): Promise<void> {
    this.#running.add(run);
    const done = () => void this.#running.delete(run);
    run.then(done, done);
    return run;
  }
}

const taskId = (connectorId: string) => `connector-sync_${connectorId}`;

const isRead = ({ implemented, config }: ConnectorInfo): boolean =>
  implemented.includes("read") && config.enabled && config.capabilities.includes("read");
