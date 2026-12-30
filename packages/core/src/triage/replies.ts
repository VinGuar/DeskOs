import type { ApprovalGate, PendingAction } from "../approvals/approval-gate.ts";
import type { AuditActor } from "../audit/audit-log.ts";
import { ConnectorFailure } from "../connectors/connector.ts";
import { ConnectorError, type ConnectorHost } from "../connectors/connector-host.ts";
import { ConnectorRequests } from "../connectors/connector-requests.ts";
import type { UnsentStore } from "../connectors/unsent-store.ts";
import { KeyedLock } from "../util/keyed-lock.ts";
import { cutText, oneLine } from "../util/text.ts";
import type { TriageItem } from "./item.ts";
import type { TriageList } from "./list.ts";
import { NoSuchTriageItemError, TriageItemChangedError } from "./suggestion-runs.ts";

/** Replies from the triage list carry this source in the Approvals inbox. */
export const TRIAGE_APPROVAL_SOURCE = "triage";

const MAX_TITLE_CHARS = 200;

/** Nothing was put in the inbox, for a reason the owner can read. */
export class ReplyNotPossibleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplyNotPossibleError";
  }
}

/** One to the same place waits in the inbox already. */
export class ReplyWaitingError extends Error {
  /** The request in the inbox. */
  readonly request: string;
  constructor(request: string) {
    super("a reply to this waits in Approvals already");
    this.name = "ReplyWaitingError";
    this.request = request;
  }
}

export interface TriageRepliesOptions {
  list: Pick<TriageList, "read">;
  connectors: ConnectorHost;
  approvals: ApprovalGate;
  /** Where an approved reply that did not clearly go through is kept for the owner. */
  unsent: UnsentStore;
  onError?: (err: unknown) => void;
}

export interface TriageReplyRequest {
  /** `thread` and `id` of the item as the owner saw it. */
  readonly thread: string;
  readonly item: string;
  /** As the owner left it. Nothing is added to it or taken out. */
  readonly text: string;
}

export interface ReplyState {
  /** Its connector can draft one now. Whether it may send is asked at the approval. */
  readonly can_reply: boolean;
  /** The request that waits in the inbox, by id. */
  readonly reply_request: string | null;
}

/**
 * Replies to what waits on the owner (F4, M5-T04): drafted by the connector
 * the message came from, put in the Approvals inbox, and sent only once
 * approved there. Design: DECISIONS.md "Using a reply (M5-T04, part 3c)".
 */
export class TriageReplies {
  readonly #o: TriageRepliesOptions;
  readonly #requests: ConnectorRequests;
  readonly #lock = new KeyedLock();

  constructor(opts: TriageRepliesOptions) {
    this.#o = opts;
    const { connectors, approvals, unsent, onError } = opts;
    this.#requests = new ConnectorRequests({
      connectors,
      approvals,
      unsent,
      source: TRIAGE_APPROVAL_SOURCE,
      ...(onError ? { onError } : {}),
    });
  }

  /** Waits again on replies still in the inbox from before a restart. */
  start(): void {
    this.#requests.start();
  }

  close(): void {
    this.#requests.close();
  }

  blocked: ConnectorRequests["blocked"] = (request) => this.#requests.blocked(request);

  /** For each item, in order: whether it can be answered, and the reply that waits. */
  follow(items: readonly TriageItem[]): ReplyState[] {
    const waiting = this.#waiting();
    return items.map(({ reply }) => ({
      can_reply:
        reply !== undefined &&
        (this.#o.connectors.get(reply.connector)?.effective.includes("draft") ?? false),
      reply_request: (reply && waiting.get(placeOf(reply))) ?? null,
    }));
  }

  /**
   * Puts a reply in the inbox and sends nothing. Only to the item as it is
   * now, and to where its connector says: the caller names no address. Throws
   * `NoSuchTriageItemError`, `TriageItemChangedError`, `ReplyWaitingError`, or
   * `ReplyNotPossibleError`.
   */
  async draft({ thread, item: id, text }: TriageReplyRequest, by: AuditActor) {
    if (text.trim() === "") throw new ReplyNotPossibleError("the reply is empty");
    const item = (await this.#o.list.read()).find((i) => i.thread === thread);
    if (!item) throw new NoSuchTriageItemError();
    if (item.id !== id) throw new TriageItemChangedError();
    const { reply, title } = item;
    if (!reply) throw new ReplyNotPossibleError("this cannot be answered from DeskOS");
    const place = placeOf(reply);
    // One at a time per place: a second click must not make a second request.
    return this.#lock.run(place, async (): Promise<PendingAction> => {
      const before = this.#waiting().get(place);
      if (before !== undefined) throw new ReplyWaitingError(before);
      try {
        return await this.#requests.submit({
          title: cutText(`Reply to ${oneLine(title)}`, MAX_TITLE_CHARS),
          ...reply,
          params: { text },
          by,
        });
      } catch (err) {
        if (err instanceof ConnectorError || ConnectorFailure.is(err)) {
          throw new ReplyNotPossibleError(err.message);
        }
        throw err;
      }
    });
  }

  /** Requests of any source, by place: one from Ask answers the same message. */
  #waiting(): Map<string, string> {
    return new Map(
      this.#o.approvals.list().map(({ id, action }) => [`${action.type} ${action.target}`, id]),
    );
  }
}

/** As `ConnectorHost.actionSpec` names it. */
const placeOf = (reply: NonNullable<TriageItem["reply"]>): string =>
  `${reply.type} ${reply.connector}:${reply.target}`;
