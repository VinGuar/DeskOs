import path from "node:path";
import { z } from "zod";
import { actionSpecSchema, type PendingAction } from "../approvals/approval-gate.ts";
import { type Clock, systemClock } from "../clock.ts";
import { operationalShape } from "../entities/jobs.ts";
import { defineTopic, type EventBus, type WorkspaceBus } from "../events/bus.ts";
import { CorruptRecordError, JsonStore } from "../storage/json-store.ts";

const MAX_REASON_CHARS = 500;

/** An approved action that is being sent, or did not clearly go through. Its id is the request's. */
export const unsentSchema = z.looseObject({
  ...operationalShape,
  title: z.string().min(1),
  /** What would have been sent, as the owner approved it. */
  summary: z.string().optional(),
  action: actionSpecSchema.pick({ type: true, target: true }),
  /** `failed`: nothing was sent. `uncertain`: it may have been. */
  state: z.enum(["sending", "failed", "uncertain"]),
  reason: z.string().default(""),
});
export type UnsentAction = z.output<typeof unsentSchema>;

export const approvalUnsentTopic = defineTopic(
  "approval.unsent",
  z.object({ count: z.number().int() }),
);

export interface UnsentStoreOptions {
  /** The workspace's `.deskos` folder. Records go in `unsent/` under it. */
  internalDir: string;
  workspaceId: string;
  clock?: Clock;
  bus?: EventBus;
  onError?: (err: unknown) => void;
}

/**
 * Approved actions that did not clearly go through, kept until the owner
 * dismisses them. A record is written before sending, so one that a crash
 * cut off is found at the next start.
 */
export class UnsentStore {
  readonly #workspaceId: string;
  readonly #store: JsonStore<typeof unsentSchema>;
  readonly #clock: Clock;
  readonly #bus: WorkspaceBus | null;
  readonly #onError: (err: unknown) => void;
  readonly #records = new Map<string, UnsentAction>();

  constructor(opts: UnsentStoreOptions) {
    this.#workspaceId = opts.workspaceId;
    this.#clock = opts.clock ?? systemClock;
    this.#store = new JsonStore(path.join(opts.internalDir, "unsent"), unsentSchema, {
      clock: this.#clock,
    });
    this.#bus = opts.bus ? opts.bus.forWorkspace(opts.workspaceId) : null;
    this.#onError = opts.onError ?? (() => {});
  }

  /** Loads what earlier runs left. A send that was cut off may have gone through. */
  async start(): Promise<void> {
    for (const id of await this.#store.ids()) {
      let record: UnsentAction | undefined;
      try {
        record = await this.#store.get(id);
      } catch (err) {
        if (!(err instanceof CorruptRecordError)) throw err;
        this.#onError(err);
      }
      if (record?.workspace_id !== this.#workspaceId) continue;
      this.#records.set(id, record);
      if (record.state === "sending") {
        await this.failed(id, "DeskOS stopped while this was being sent", true);
      }
    }
  }

  /** Oldest first, without those still being sent. */
  list(): UnsentAction[] {
    return [...this.#records.values()]
      .filter((r) => r.state !== "sending")
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  }

  /** Call before sending. When this throws, do not send. */
  async sending(request: PendingAction): Promise<void> {
    const now = this.#now();
    const record = unsentSchema.parse({
      id: request.id,
      workspace_id: this.#workspaceId,
      created_at: now,
      updated_at: now,
      source: request.source,
      title: request.title,
      ...(request.summary === undefined ? {} : { summary: request.summary }),
      action: request.action,
      state: "sending",
    });
    this.#records.set(record.id, record);
    await this.#store.put(record.id, record);
  }

  /** It went through. Never throws: the sending is done, whatever the disk says. */
  async sent(id: string): Promise<void> {
    this.#records.delete(id);
    await this.#store.delete(id).catch((err: unknown) => this.#onError(err));
  }

  async failed(id: string, reason: string, uncertain: boolean): Promise<void> {
    const before = this.#records.get(id);
    if (!before) return;
    const record: UnsentAction = {
      ...before,
      state: uncertain ? "uncertain" : "failed",
      reason: reason.slice(0, MAX_REASON_CHARS),
      updated_at: this.#now(),
    };
    this.#records.set(id, record);
    // Shown even when it cannot be saved.
    await this.#store.put(id, record).catch((err: unknown) => this.#onError(err));
    this.#changed();
  }

  /** The owner has seen it. False: there is no such record. */
  async dismiss(id: string): Promise<boolean> {
    const record = this.#records.get(id);
    if (!record || record.state === "sending") return false;
    await this.#store.delete(id);
    this.#records.delete(id);
    this.#changed();
    return true;
  }

  #now(): string {
    return new Date(this.#clock.now()).toISOString();
  }

  #changed(): void {
    this.#bus
      ?.publish(approvalUnsentTopic, { count: this.list().length })
      .catch((err: unknown) => this.#onError(err));
  }
}
