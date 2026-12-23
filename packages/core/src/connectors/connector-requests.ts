import type { Approval, ApprovalGate, PendingAction } from "../approvals/approval-gate.ts";
import type { AuditActor } from "../audit/audit-log.ts";
import type { ActResult } from "./connector.ts";
import { type ActBlock, type ConnectorHost, mayHaveHappened } from "./connector-host.ts";
import type { UnsentStore } from "./unsent-store.ts";

export interface ConnectorRequestsOptions {
  connectors: ConnectorHost;
  approvals: ApprovalGate;
  /** Where an approved request that did not clearly go through is kept for the owner. */
  unsent: UnsentStore;
  /** Requests in the inbox with this source are this object's to carry out. One object per source. */
  source: string;
  /** How a request ended, once the unsent list knows it too. Errors go to `onError`. */
  onEnd?: (request: PendingAction, end: RequestEnd) => void | Promise<void>;
  onError?: (err: unknown) => void;
}

/** `failed`: nothing was sent. `uncertain`: it may have been. */
export type RequestEnd =
  | { kind: "sent"; result: ActResult }
  | { kind: "rejected" | "expired" }
  | { kind: "failed" | "uncertain"; reason: string };

export interface ConnectorRequestInput {
  /** Shown to the owner in the inbox. */
  title: string;
  connector: string;
  type: string;
  /** Without the connector's id. */
  target: string;
  params: Record<string, unknown>;
  by: AuditActor;
}

/**
 * Requests to write through a connector: drafted by the connector, decided by
 * the owner in the inbox, then sent once through `ConnectorHost.act` with the
 * approval's own spec. What did not clearly go through goes to the unsent list.
 */
export class ConnectorRequests {
  readonly #o: ConnectorRequestsOptions;
  readonly #onError: (err: unknown) => void;
  readonly #watching = new Set<string>();
  #closed = false;

  constructor(opts: ConnectorRequestsOptions) {
    this.#o = opts;
    this.#onError = opts.onError ?? (() => {});
  }

  /** Waits again on requests still in the inbox from before a restart. */
  start(): void {
    for (const p of this.pending()) this.#watch(p);
  }

  close(): void {
    this.#closed = true;
  }

  /** This source's requests the owner has not decided. */
  pending(): PendingAction[] {
    return this.#o.approvals.list().filter((p) => p.source === this.#o.source);
  }

  /** Drafts it and puts it in the inbox. Sends nothing. Throws what the connector's draft throws. */
  async submit(input: ConnectorRequestInput): Promise<PendingAction> {
    const { connectors, approvals, source } = this.#o;
    const { type, target, params } = input;
    const draft = await connectors.draft(
      input.connector,
      { type, target, params },
      { by: input.by },
    );
    const pending = await approvals.submit({
      title: input.title,
      summary: draft.preview,
      action: connectors.actionSpec(input.connector, {
        type: draft.type,
        target: draft.target,
        params: draft.params,
      }),
      requested_by: input.by,
      source,
    });
    this.#watch(pending);
    return pending;
  }

  /**
   * Why approving this request would send nothing now, in words for the owner.
   * Null when it would be tried, and for requests of another source.
   */
  blocked(request: PendingAction): string | null {
    const { connectors, approvals, source } = this.#o;
    if (request.source !== source) return null;
    const { type, target } = request.action;
    const block = connectors.actBlock({ type, target });
    if (block !== null) return blockText(block, target.split(":", 1)[0] ?? "", type);
    return approvals.paused
      ? "Automation is paused, so this cannot be sent. Resume automation first."
      : null;
  }

  /** Sends it once approved; a rejection or expiry ends it. */
  #watch(request: PendingAction): void {
    if (this.#watching.has(request.id)) return;
    this.#watching.add(request.id);
    void this.#o.approvals
      .awaitDecision(request.id)
      .then(async (decision) => {
        if (decision.kind !== "approval") {
          await this.#o.onEnd?.(request, {
            kind: decision.reason === "expired" ? "expired" : "rejected",
          });
          return;
        }
        if (this.#closed) {
          // Approved, so it is no longer in the inbox: without this nothing would say it was not sent.
          const reason = "DeskOS was stopping, so nothing was sent";
          await this.#o.unsent.sending(request);
          await this.#o.unsent.failed(request.id, reason, false);
          await this.#o.onEnd?.(request, { kind: "failed", reason });
          return;
        }
        await this.#send(decision, request);
      })
      .catch((err: unknown) => this.#onError(err))
      .finally(() => this.#watching.delete(request.id));
  }

  async #send(approval: Approval, request: PendingAction): Promise<void> {
    const { connectors, unsent } = this.#o;
    let tried = false;
    let result: ActResult;
    try {
      await unsent.sending(request);
      tried = true;
      result = await connectors.act(approval);
    } catch (err) {
      const reason = err instanceof Error ? err.message || err.name : String(err);
      const uncertain = tried && mayHaveHappened(err);
      await unsent.failed(request.id, reason, uncertain);
      await this.#o.onEnd?.(request, { kind: uncertain ? "uncertain" : "failed", reason });
      throw err;
    }
    await unsent.sent(request.id);
    await this.#o.onEnd?.(request, { kind: "sent", result });
  }
}

function blockText(block: ActBlock, connector: string, type: string): string {
  const restart = "then restart DeskOS";
  switch (block) {
    case "act_not_enabled":
    case "type_not_enabled":
      return `Sending is turned off for the connector "${connector}". To turn it on, add "act" to its capabilities and "${type}" to its act_types in the config, ${restart}. The RUNBOOK says which permission it needs.`;
    case "disabled":
      return `The connector "${connector}" is turned off. Turn it on in the config, ${restart}.`;
    case "unauthorized":
      return `The connector "${connector}" is not signed in. Connect it again (see the RUNBOOK) before approving this.`;
    case "unknown_connector":
      return `There is no connector "${connector}" in this workspace now. Put it back in the config, ${restart}.`;
    case "not_supported":
    case "no_gate":
      return `The connector "${connector}" cannot send anything.`;
  }
}
