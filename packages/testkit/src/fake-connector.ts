import {
  type ActRequest,
  type ActResult,
  type Approval,
  type Capability,
  type Connector,
  ConnectorFailure,
  type Draft,
  type DraftRequest,
  type FetchPage,
  type HealthReport,
  type RawItem,
} from "@deskos/core";

/** What the next calls should do instead of succeeding. */
export type FakeConnectorFault =
  | "unauthorized"
  | "rate_limited"
  | "error"
  | "malformed"
  /** Never settles until the signal aborts. */
  | "hang";

export type FakeConnectorOp = "health" | "read" | "draft" | "act";

export interface FakeConnectorCall {
  op: FakeConnectorOp;
  cursor?: string | null;
  type?: string;
  target?: string;
}

export interface FakeConnectorOptions {
  id: string;
  kind: string;
  provider?: string;
  capabilities?: readonly Capability[];
  items?: RawItem[];
  pageSize?: number;
}

/**
 * Scriptable connector (SPEC 10.4). Cursor is the index of the next item, so
 * re-reading from a cursor never duplicates. Faults are queued per operation
 * with `failNext` or held with `failAlways`. Records calls and every act it
 * performed, so tests can assert nothing was sent.
 */
export class FakeConnector implements Connector {
  readonly id: string;
  readonly kind: string;
  readonly provider: string;
  readonly capabilities: readonly Capability[];
  readonly items: RawItem[];
  readonly calls: FakeConnectorCall[] = [];
  readonly drafts: Draft[] = [];
  readonly performed: { req: ActRequest; approvalId: string }[] = [];
  pageSize: number;
  healthReport: HealthReport = { status: "ok" };
  readonly #queued = new Map<FakeConnectorOp, FakeConnectorFault[]>();
  readonly #always = new Map<FakeConnectorOp, FakeConnectorFault>();

  constructor(opts: FakeConnectorOptions) {
    this.id = opts.id;
    this.kind = opts.kind;
    this.provider = opts.provider ?? "fake";
    this.capabilities = Object.freeze([...(opts.capabilities ?? ["read", "draft", "act"])]);
    this.items = [...(opts.items ?? [])];
    this.pageSize = opts.pageSize ?? 50;
  }

  failNext(op: FakeConnectorOp, fault: FakeConnectorFault, times = 1): void {
    const list = this.#queued.get(op) ?? [];
    for (let i = 0; i < times; i++) list.push(fault);
    this.#queued.set(op, list);
  }

  failAlways(op: FakeConnectorOp, fault: FakeConnectorFault | null): void {
    if (fault === null) this.#always.delete(op);
    else this.#always.set(op, fault);
  }

  async health(signal: AbortSignal): Promise<HealthReport> {
    this.calls.push({ op: "health" });
    await this.#fault("health", signal);
    return this.healthReport;
  }

  async fetchSince(cursor: string | null, signal: AbortSignal): Promise<FetchPage> {
    this.calls.push({ op: "read", cursor });
    if ((await this.#fault("read", signal)) === "malformed") {
      return { items: [{ nope: true }], next: 5 } as unknown as FetchPage;
    }
    const start = cursor === null ? 0 : Number.parseInt(cursor, 10);
    if (!Number.isInteger(start) || start < 0) {
      throw new ConnectorFailure("error", `bad cursor ${JSON.stringify(cursor)}`);
    }
    const end = Math.min(start + this.pageSize, this.items.length);
    return {
      items: this.items.slice(start, end),
      next: String(end),
      more: end < this.items.length,
    };
  }

  async draft(req: DraftRequest, signal: AbortSignal): Promise<Draft> {
    this.calls.push({ op: "draft", type: req.type, target: req.target });
    if ((await this.#fault("draft", signal)) === "malformed") {
      return { preview: 1 } as unknown as Draft;
    }
    const draft: Draft = {
      id: `draft-${this.drafts.length + 1}`,
      type: req.type,
      target: req.target,
      preview: `${req.type} to ${req.target}`,
      params: req.params,
    };
    this.drafts.push(draft);
    return draft;
  }

  async act(req: ActRequest, approval: Approval, signal: AbortSignal): Promise<ActResult> {
    this.calls.push({ op: "act", type: req.type, target: req.target });
    if ((await this.#fault("act", signal)) === "malformed") {
      return { ref: 7 } as unknown as ActResult;
    }
    this.performed.push({ req, approvalId: approval.id });
    return { ref: `${this.id}-act-${this.performed.length}` };
  }

  /** Applies a queued or held fault. Returns "malformed" for the caller to act on. */
  async #fault(op: FakeConnectorOp, signal: AbortSignal): Promise<"malformed" | null> {
    const fault = this.#queued.get(op)?.shift() ?? this.#always.get(op);
    switch (fault) {
      case undefined:
        return null;
      case "malformed":
        return "malformed";
      case "hang":
        await new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return null;
      case "rate_limited":
        throw new ConnectorFailure("rate_limited", "slow down", { retryAfterMs: 30_000 });
      case "unauthorized":
        throw new ConnectorFailure("unauthorized", "token expired");
      default:
        throw new ConnectorFailure("error", "source is down");
    }
  }
}
