import type { ApprovalGate, PendingAction } from "../approvals/approval-gate.ts";
import type { AuditActor } from "../audit/audit-log.ts";
import type { ConnectorHost } from "../connectors/connector-host.ts";
import { ConnectorRequests } from "../connectors/connector-requests.ts";
import type { UnsentStore } from "../connectors/unsent-store.ts";
import { NoteRepository } from "../entities/note-repository.ts";
import { type PRIORITIES, workItemSchema } from "../entities/notes.ts";
import { syncNote } from "../search/index-sync.ts";
import type { NoteIndex } from "../search/note-index.ts";
import type { Vault } from "../vault/vault.ts";
import type { ChatContextSource } from "./context.ts";

/** What an accepted proposal made, and where the UI opens it. */
export interface ProposalResult {
  ref: string;
  view: string;
}

/**
 * The only things an accepted proposal can do (F13 AC2). Called by the chat
 * engine, and only from the owner's accept: never while answering.
 */
export interface ProposalActions {
  saveNote(input: { title: string; body: string }): Promise<ProposalResult>;
  createWorkItem(input: {
    title: string;
    body: string;
    due?: string;
    priority?: (typeof PRIORITIES)[number];
  }): Promise<ProposalResult>;
  /** Drafts the reply and puts it in the Approvals inbox. Sends nothing. */
  draftReply(input: {
    text: string;
    title: string;
    target: { kind: string; id: string };
  }): Promise<ProposalResult>;
  /** Queues the job at once (the owner clicked Start). It runs in a sandbox; nothing lands without approval. */
  startJob?(input: { title: string; instructions: string }): Promise<ProposalResult>;
}

/** The proposal cannot be carried out here, for a reason the owner can read. */
export class ProposalNotPossibleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalNotPossibleError";
  }
}

/** Requests Ask puts in the Approvals inbox carry this source. */
export const CHAT_APPROVAL_SOURCE = "chat";
/** Vault folder for notes saved from Ask. */
export const CHAT_NOTES_FOLDER = "Notes";

const OWNER: AuditActor = Object.freeze({ type: "user", id: "owner" });

export interface WorkspaceProposalActionsOptions {
  vault: Vault;
  index: NoteIndex;
  /** Read on every reply, like the engine's sources. */
  sources: () => readonly ChatContextSource[];
  connectors?: ConnectorHost;
  approvals?: ApprovalGate;
  /** Where an approved reply that did not clearly go through is kept for the owner. */
  unsent: UnsentStore;
  /** Creates and queues a job in this workspace; returns its id. Absent: jobs only open the form. */
  startJob?: (input: { title: string; instructions: string }) => Promise<{ id: string }>;
  onError?: (err: unknown) => void;
}

/**
 * Proposal actions for one workspace. Notes and work items are local drafts
 * in the vault. A reply is drafted by the connector that owns the source and
 * submitted to the ApprovalGate; it is sent only after the owner approves it
 * in the inbox, through `ConnectorHost.act` with the approval's own spec.
 */
export class WorkspaceProposalActions implements ProposalActions {
  readonly #o: WorkspaceProposalActionsOptions;
  readonly #workItems: NoteRepository<typeof workItemSchema>;
  /** Null: nothing here can take a reply. */
  readonly #replies: ConnectorRequests | null;

  constructor(opts: WorkspaceProposalActionsOptions) {
    this.#o = opts;
    this.#workItems = new NoteRepository(opts.vault, opts.index, "work-item", workItemSchema);
    const { connectors, approvals, unsent, onError } = opts;
    this.#replies =
      connectors && approvals
        ? new ConnectorRequests({
            connectors,
            approvals,
            unsent,
            source: CHAT_APPROVAL_SOURCE,
            ...(onError ? { onError } : {}),
          })
        : null;
  }

  /** Waits again on reply drafts still in the inbox from before a restart. */
  start(): void {
    this.#replies?.start();
  }

  close(): void {
    this.#replies?.close();
  }

  /**
   * Why approving this request would send nothing now, in words for the owner.
   * Null when it would be tried, and for requests that are not replies.
   */
  blocked(request: PendingAction): string | null {
    return this.#replies?.blocked(request) ?? null;
  }

  async startJob(input: { title: string; instructions: string }): Promise<ProposalResult> {
    if (!this.#o.startJob) throw new ProposalNotPossibleError("jobs cannot be started here");
    const { id } = await this.#o.startJob(input);
    return { ref: id, view: "job" };
  }

  async saveNote(input: { title: string; body: string }): Promise<ProposalResult> {
    const { path } = await this.#o.vault.createPlain({
      title: input.title,
      body: input.body,
      folder: CHAT_NOTES_FOLDER,
    });
    await syncNote(this.#o.vault, this.#o.index, path);
    return { ref: path, view: "note" };
  }

  async createWorkItem(input: {
    title: string;
    body: string;
    due?: string;
    priority?: (typeof PRIORITIES)[number];
  }): Promise<ProposalResult> {
    const created = await this.#workItems.create(
      {
        title: input.title,
        ...(input.due === undefined ? {} : { due: input.due }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
      },
      { body: input.body },
    );
    return { ref: created.note.id, view: "work-item" };
  }

  async draftReply(input: {
    text: string;
    title: string;
    target: { kind: string; id: string };
  }): Promise<ProposalResult> {
    const owner = this.#o.sources().find((s) => s.kinds.includes(input.target.kind));
    const where = owner?.replyTarget
      ? await owner.replyTarget(input.target.kind, input.target.id)
      : null;
    if (!where || !this.#replies) {
      throw new ProposalNotPossibleError(
        "nothing connected to this workspace can take a reply to that source",
      );
    }
    const pending = await this.#replies.submit({
      title: input.title,
      connector: where.connector,
      type: where.type,
      target: where.target,
      params: { text: input.text },
      by: OWNER,
    });
    return { ref: pending.id, view: "approvals" };
  }
}
