import { z } from "zod";
import { AiDisabledError } from "../ai-switch.ts";
import type { AuditActor, AuditLog } from "../audit/audit-log.ts";
import { type Clock, systemClock } from "../clock.ts";
import { defineTopic, type EventBus, type Topic, type WorkspaceBus } from "../events/bus.ts";
import { redactSecrets } from "../redact/secrets.ts";
import { KeyedLock } from "../util/keyed-lock.ts";
import type { ChatModel, ChatModelEvent, ChatModelMessage } from "./chat-model.ts";
import {
  type ChatContextSource,
  CONTEXT_ID_MAX,
  CONTEXT_KIND,
  type ContextBudget,
  type ContextItem,
  type ContextTarget,
  citedRefs,
  DEFAULT_CONTEXT_BUDGET,
  queryTerms,
  type SelectedContext,
  selectContext,
} from "./context.ts";
import {
  type ChatMessage,
  type ChatMessageInput,
  type ChatProposal,
  type Conversation,
  type ConversationStore,
  type ConversationSummary,
  MAX_QUESTION_CHARS,
} from "./conversation-store.ts";
import { CHAT_JOB_MODE, CHAT_SYSTEM_PROMPT, CHAT_TALK_MODE } from "./prompt.ts";
import { type ProposalActions, ProposalNotPossibleError } from "./proposal-actions.ts";
import { applyProposalEdits, extractProposals, type ProposalEdits } from "./proposals.ts";

/** Earlier messages sent with a question, newest first until this many characters. */
export const DEFAULT_HISTORY_CHARS = 24_000;
/** A context source that takes longer is skipped for that question. */
export const DEFAULT_SOURCE_TIMEOUT_MS = 5000;
const OWNER: AuditActor = Object.freeze({ type: "user", id: "owner" });

export const chatDeltaTopic = defineTopic(
  "chat.delta",
  z.object({ conversation_id: z.string(), message_id: z.string(), text: z.string() }),
);
/** A message was saved: the owner's question, or an answer that ended. */
export const chatMessageTopic = defineTopic(
  "chat.message",
  z.object({
    conversation_id: z.string(),
    message_id: z.string(),
    role: z.enum(["user", "assistant"]),
    status: z.string(),
  }),
);
export const chatDeletedTopic = defineTopic(
  "chat.deleted",
  z.object({ conversation_id: z.string() }),
);

export class InvalidQuestionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidQuestionError";
  }
}

/** The conversation is still answering an earlier question. */
export class ChatBusyError extends Error {
  constructor(id: string) {
    super(`conversation ${id} is still answering; wait or stop it`);
    this.name = "ChatBusyError";
  }
}

export class NoSuchProposalError extends Error {
  constructor(id: string) {
    super(`no such proposal: ${id}`);
    this.name = "NoSuchProposalError";
  }
}

/** The proposal was already accepted or dismissed. Each one is used at most once. */
export class ProposalDecidedError extends Error {
  readonly status: string;
  constructor(id: string, status: string) {
    super(`proposal ${id} is already ${status}`);
    this.name = "ProposalDecidedError";
    this.status = status;
  }
}

export interface ProposalOutcome {
  proposal: ChatProposal;
  /** Job proposals: the new job form, filled in. No job exists until the owner submits it. */
  prefill?: { title: string; instructions: string };
}

export interface ChatEngineOptions {
  workspaceId: string;
  store: ConversationStore;
  model: ChatModel;
  audit: AuditLog;
  /** Read on every question, so a change applies at once. */
  aiEnabled: () => boolean;
  bus?: EventBus;
  clock?: Clock;
  /** Model name or alias passed to the ChatModel. */
  modelName?: string;
  timeoutMs?: number;
  historyChars?: number;
  /** Where workspace data comes from, read on every question (packs can come and go). */
  sources?: () => readonly ChatContextSource[];
  contextBudget?: ContextBudget;
  sourceTimeoutMs?: number;
  /** What accepted proposals may do. Absent: only job proposals (a prefilled form) work. */
  proposals?: ProposalActions;
  onError?: (err: unknown) => void;
}

export interface ChatStatus {
  enabled: boolean;
  /** Why Ask is off, in words for the owner. */
  reason: string | null;
  /** Where questions go. */
  to: string;
  model: string | null;
}

export interface AskInput {
  /** Continue this conversation. Absent: start a new one. */
  conversationId?: string;
  question: string;
  /** The owner checked "Make this a job": the answer is one job proposal to start. */
  asJob?: boolean;
}

export interface AskHandle {
  conversation_id: string;
  question: ChatMessage;
  /** The id the answer will be saved under; `chat.delta` events carry it. */
  answer_id: string;
  /** The saved answer, whatever way it ended. Never rejects. */
  done: Promise<ChatMessage>;
}

interface Active {
  controller: AbortController;
  done: Promise<unknown>;
}

/**
 * One workspace's Ask (F13): conversations, the AI switch, and streaming
 * answers from a ChatModel that has no tools. Read and draft only: nothing
 * here can change workspace data except the conversation files themselves.
 * Design: DECISIONS.md "Ask chat engine (M2b-T01)".
 */
export class ChatEngine {
  readonly workspaceId: string;
  readonly #o: ChatEngineOptions;
  readonly #bus: WorkspaceBus | null;
  readonly #clock: Clock;
  readonly #active = new Map<string, Active>();
  readonly #onError: (err: unknown) => void;
  readonly #deciding = new KeyedLock();
  #closed = false;

  constructor(opts: ChatEngineOptions) {
    if (opts.store.workspaceId !== opts.workspaceId) {
      throw new Error("conversation store belongs to another workspace");
    }
    this.workspaceId = opts.workspaceId;
    this.#o = opts;
    this.#bus = opts.bus ? opts.bus.forWorkspace(opts.workspaceId) : null;
    this.#clock = opts.clock ?? systemClock;
    this.#onError = opts.onError ?? (() => {});
  }

  status(): ChatStatus {
    const enabled = this.#o.aiEnabled();
    return {
      enabled,
      reason: enabled ? null : new AiDisabledError("Ask").message,
      to: this.#o.model.label,
      model: this.#o.modelName ?? null,
    };
  }

  list(): Promise<ConversationSummary[]> {
    return this.#o.store.list((id, err) => this.#onError(new Error(`chat ${id}: ${String(err)}`)));
  }

  get(id: string): Promise<Conversation | undefined> {
    return this.#o.store.get(id);
  }

  /** Whether a conversation is answering right now. */
  answering(id: string): boolean {
    return this.#active.has(id);
  }

  /**
   * Saves the question and starts the answer. Throws before saving anything
   * when AI is off (no model call, AC4), the question is empty or too long,
   * or the conversation is still answering.
   */
  async ask(input: AskInput): Promise<AskHandle> {
    if (this.#closed) throw new Error("chat engine is closed");
    const typed = input.question.trim();
    if (typed.length === 0) throw new InvalidQuestionError("question is empty");
    if (typed.length > MAX_QUESTION_CHARS) {
      throw new InvalidQuestionError(`question is longer than ${MAX_QUESTION_CHARS} characters`);
    }
    // A pasted secret is never stored or sent (SPEC 9.6).
    const question = redactSecrets(typed).text;
    if (!this.#o.aiEnabled()) {
      await this.#o.audit.record({
        actor: OWNER,
        action: "chat.refused",
        outcome: "denied",
        ...(input.conversationId ? { target: `chat:${input.conversationId}` } : {}),
        data: { reason: "ai_disabled" },
      });
      throw new AiDisabledError("Ask");
    }

    // Claimed before the first await, so two questions cannot race into one conversation.
    const controller = new AbortController();
    let claimed: string | null = null;
    let started = false;
    if (input.conversationId !== undefined) {
      if (this.#active.has(input.conversationId)) throw new ChatBusyError(input.conversationId);
      claimed = input.conversationId;
      this.#active.set(claimed, { controller, done: Promise.resolve() });
    }
    try {
      const conversation =
        claimed === null
          ? await this.#o.store.create(question)
          : await this.#o.store.require(claimed);
      claimed = conversation.id;
      this.#active.set(claimed, { controller, done: Promise.resolve() });

      const history = this.#history(conversation.messages);
      const userId = this.#o.store.newId();
      const updated = await this.#o.store.append(conversation.id, [
        {
          id: userId,
          role: "user",
          content: question,
          at: this.#now(),
          ...(input.asJob === true ? { as_job: true } : {}),
        },
      ]);
      const questionMessage = updated.messages.at(-1) as ChatMessage;
      const answerId = this.#o.store.newId();
      await this.#emit(chatMessageTopic, {
        conversation_id: conversation.id,
        message_id: userId,
        role: "user",
        status: "complete",
      });

      const id = conversation.id;
      started = true;
      const previous = [...history].reverse().find((m) => m.role === "user")?.content ?? "";
      const done = this.#answer({
        conversationId: id,
        questionId: userId,
        answerId,
        question,
        previous,
        asJob: input.asJob === true,
        messages: [...history, { role: "user", content: question }],
        signal: controller.signal,
      }).finally(() => {
        if (this.#active.get(id)?.controller === controller) this.#active.delete(id);
      });
      this.#active.set(id, { controller, done });
      return { conversation_id: id, question: questionMessage, answer_id: answerId, done };
    } catch (err) {
      if (!started && claimed !== null && this.#active.get(claimed)?.controller === controller) {
        this.#active.delete(claimed);
      }
      throw err;
    }
  }

  /**
   * Where a citation leads: the source that owns the kind looks the item up
   * (F13 AC1). Null when the kind is unknown or the item is gone.
   */
  async resolve(kind: string, id: string): Promise<ContextTarget | null> {
    if (!CONTEXT_KIND.test(kind) || id.length === 0 || id.length > CONTEXT_ID_MAX) return null;
    for (const source of this.#o.sources?.() ?? []) {
      if (!source.kinds.includes(kind)) continue;
      try {
        const target = await source.resolve(kind, id);
        if (target) return target;
      } catch (err) {
        this.#onError(err);
      }
    }
    return null;
  }

  /**
   * The owner accepts a proposal (F13 AC2): the only way one runs. Notes and
   * work items are written to the vault, a reply is drafted into the
   * Approvals inbox. A job proposal with `start` queues the job at once (it
   * runs in a sandbox and lands only after approval); without it, it returns
   * the job form filled in and stays open. Each proposal is used at most once.
   */
  async acceptProposal(
    conversationId: string,
    messageId: string,
    proposalId: string,
    edits: ProposalEdits = {},
    opts: { start?: boolean } = {},
  ): Promise<ProposalOutcome> {
    return this.#deciding.run(`${conversationId}/${messageId}/${proposalId}`, async () => {
      const current = await this.#proposal(conversationId, messageId, proposalId);
      const p = applyProposalEdits(current, edits);
      const target = `chat:${conversationId}/${messageId}/${proposalId}`;
      const edited = Object.keys(edits).length > 0;
      if (p.kind === "job" && opts.start !== true) {
        await this.#o.audit.record({
          actor: OWNER,
          action: "chat.proposal_opened",
          outcome: "ok",
          target,
          data: { kind: p.kind, edited },
        });
        return { proposal: current, prefill: { title: p.title, instructions: p.body } };
      }
      const actions = this.#o.proposals;
      let result: { ref: string; view: string };
      try {
        if (!actions) throw new ProposalNotPossibleError("proposals are not available here");
        if (p.kind === "job") {
          if (!actions.startJob) throw new ProposalNotPossibleError("jobs cannot be started here");
          result = await actions.startJob({ title: p.title, instructions: p.body });
        } else if (p.kind === "note") {
          result = await actions.saveNote({ title: p.title, body: p.body });
        } else if (p.kind === "work-item") {
          result = await actions.createWorkItem({
            title: p.title,
            body: p.body,
            ...(p.due ? { due: p.due } : {}),
            ...(p.priority ? { priority: p.priority } : {}),
          });
        } else {
          if (!p.target) throw new ProposalNotPossibleError("the reply has no source to answer");
          result = await actions.draftReply({
            text: p.body,
            title: p.title,
            target: { kind: p.target.kind, id: p.target.id },
          });
        }
      } catch (err) {
        await this.#o.audit
          .record({
            actor: OWNER,
            action: "chat.proposal_failed",
            outcome: err instanceof ProposalNotPossibleError ? "denied" : "error",
            target,
            data: { kind: p.kind, error: messageOf(err).slice(0, 500) },
          })
          .catch((e: unknown) => this.#onError(e));
        throw err;
      }
      const decided: ChatProposal = {
        ...p,
        status: "accepted",
        decided_at: this.#now(),
        result: { ref: result.ref.slice(0, 512), view: result.view },
      };
      await this.#o.audit.record({
        actor: OWNER,
        action: "chat.proposal_accepted",
        outcome: "ok",
        target,
        refs: { outputs: [`${result.view}:${result.ref}`] },
        data: { kind: p.kind, edited },
      });
      await this.#saveProposal(conversationId, messageId, decided);
      return { proposal: decided };
    });
  }

  /** The owner sets a proposal aside. It can no longer be accepted. */
  async dismissProposal(
    conversationId: string,
    messageId: string,
    proposalId: string,
  ): Promise<ChatProposal> {
    return this.#deciding.run(`${conversationId}/${messageId}/${proposalId}`, async () => {
      const current = await this.#proposal(conversationId, messageId, proposalId);
      const decided: ChatProposal = { ...current, status: "dismissed", decided_at: this.#now() };
      await this.#saveProposal(conversationId, messageId, decided);
      await this.#o.audit.record({
        actor: OWNER,
        action: "chat.proposal_dismissed",
        outcome: "ok",
        target: `chat:${conversationId}/${messageId}/${proposalId}`,
        data: { kind: current.kind },
      });
      return decided;
    });
  }

  async #proposal(conversationId: string, messageId: string, proposalId: string) {
    const c = await this.#o.store.require(conversationId);
    const m = c.messages.find((x) => x.id === messageId);
    const p = m?.role === "assistant" ? m.proposals?.find((x) => x.id === proposalId) : undefined;
    if (!p) throw new NoSuchProposalError(proposalId);
    if (p.status !== "open") throw new ProposalDecidedError(proposalId, p.status);
    return p;
  }

  async #saveProposal(conversationId: string, messageId: string, p: ChatProposal): Promise<void> {
    await this.#o.store.updateMessage(conversationId, messageId, (m) => ({
      ...m,
      proposals: (m.proposals ?? []).map((x) => (x.id === p.id ? p : x)),
    }));
  }

  /** Stops an answer. True if one was running. */
  cancel(id: string): boolean {
    const a = this.#active.get(id);
    if (!a) return false;
    a.controller.abort();
    return true;
  }

  /** Stops any answer, then removes the conversation's file (AC7). */
  async delete(id: string): Promise<boolean> {
    const a = this.#active.get(id);
    if (a) {
      a.controller.abort();
      await a.done.catch(() => {});
    }
    const removed = await this.#o.store.delete(id);
    if (removed) {
      await this.#o.audit.record({
        actor: OWNER,
        action: "chat.deleted",
        outcome: "ok",
        target: `chat:${id}`,
      });
      await this.#emit(chatDeletedTopic, { conversation_id: id });
    }
    return removed;
  }

  /** Stops every answer and waits for each to be saved. */
  async close(): Promise<void> {
    this.#closed = true;
    const running = [...this.#active.values()];
    for (const a of running) a.controller.abort();
    await Promise.all(running.map((a) => a.done.catch(() => {})));
  }

  /** Earlier messages to send: owner turns and finished answers, newest first within the budget. */
  #history(messages: readonly ChatMessage[]): ChatModelMessage[] {
    const budget = this.#o.historyChars ?? DEFAULT_HISTORY_CHARS;
    const out: ChatModelMessage[] = [];
    let used = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m) continue;
      if (m.role === "assistant" && m.status !== "complete") continue;
      if (used + m.content.length > budget) break;
      used += m.content.length;
      out.unshift({ role: m.role, content: m.content });
    }
    // A transcript that starts with an answer has lost its question; drop it.
    while (out[0]?.role === "assistant") out.shift();
    return out;
  }

  async #answer(t: {
    conversationId: string;
    questionId: string;
    answerId: string;
    question: string;
    /** The owner's previous question, for follow-ups that leave out the subject. */
    previous: string;
    asJob: boolean;
    messages: ChatModelMessage[];
    signal: AbortSignal;
  }): Promise<ChatMessage> {
    const { conversationId, answerId, messages, signal } = t;
    let selected: SelectedContext[] = [];
    let failedSources: string[] = [];
    let sent: ChatMessageInput["sent"];
    let redacted = 0;
    const scrub = (text: string) => {
      const r = redactSecrets(text);
      redacted += r.count;
      return r.text;
    };
    if (!signal.aborted) {
      const gathered = await this.#gather(t.question, t.previous, signal);
      // Likely secrets never leave the machine (SPEC 9.6).
      selected = gathered.selected.map((s) => ({
        ...s,
        title: scrub(s.title),
        text: scrub(s.text),
      }));
      failedSources = gathered.failed;
    }
    const outgoing = messages.map((m) => ({ ...m, content: scrub(m.content) }));
    if (!signal.aborted) {
      sent = {
        to: this.#o.model.label,
        model: this.#o.modelName ?? "default",
        history: messages.length - 1,
        ...(redacted > 0 ? { redacted } : {}),
        sources: selected.map((s) => ({
          ref: s.ref,
          kind: s.kind,
          id: s.id,
          title: clip(s.title),
        })),
      };
      // Recorded before anything leaves the machine (SPEC 9.3, 9.8). Content by reference only.
      await this.#o.audit.record({
        actor: OWNER,
        action: "chat.sent",
        outcome: "ok",
        target: `chat:${conversationId}`,
        refs: {
          inputs: [
            `chat:${conversationId}/${t.questionId}`,
            ...selected.map((s) => `${s.kind}:${s.id}`),
          ],
        },
        data: {
          answer_id: answerId,
          to: sent.to,
          model: sent.model,
          history: sent.history,
          chars:
            outgoing.reduce((n, m) => n + m.content.length, 0) +
            selected.reduce((n, s) => n + s.text.length + s.title.length, 0),
          sources: selected.length,
          redacted,
          ...(failedSources.length > 0 ? { failed_sources: failedSources } : {}),
        },
      });
    }
    let text = "";
    let terminal: Extract<ChatModelEvent, { kind: "done" | "error" }> | null = null;
    try {
      if (signal.aborted) throw new CancelledBeforeSend();
      const stream = this.#o.model.complete(
        {
          system: `${CHAT_SYSTEM_PROMPT}\n${t.asJob ? CHAT_JOB_MODE : CHAT_TALK_MODE}`,
          messages: outgoing,
          data: selected.map((s) => ({
            ref: s.ref,
            kind: s.kind,
            title: s.title,
            relevance: s.relevance,
            text: s.text,
          })),
          ...(this.#o.modelName ? { model: this.#o.modelName } : {}),
          ...(this.#o.timeoutMs ? { timeoutMs: this.#o.timeoutMs } : {}),
        },
        signal,
      );
      for await (const ev of stream) {
        if (ev.kind === "delta") {
          if (ev.text.length === 0) continue;
          text += ev.text;
          await this.#emit(chatDeltaTopic, {
            conversation_id: conversationId,
            message_id: answerId,
            text: ev.text,
          });
        } else {
          terminal = ev;
          break;
        }
      }
    } catch (err) {
      terminal =
        err instanceof CancelledBeforeSend
          ? { kind: "error", reason: "cancelled", message: "cancelled" }
          : { kind: "error", reason: "crashed", message: messageOf(err) };
    }
    if (!terminal) {
      terminal = signal.aborted
        ? { kind: "error", reason: "cancelled", message: "cancelled" }
        : { kind: "error", reason: "crashed", message: "the model stopped without an answer" };
    }
    if (terminal.kind === "error" && signal.aborted) {
      terminal = { kind: "error", reason: "cancelled", message: "cancelled" };
    }

    // Suggested actions become inert proposals; nothing here runs them (F13 AC2).
    const found = terminal.kind === "done" ? extractProposals(terminal.text, selected) : null;
    // Jobs only when the owner asked for one; at most one then.
    const extracted = found && {
      ...found,
      proposals: t.asJob
        ? found.proposals.filter(
            (p, i, all) => p.kind !== "job" || all.findIndex((q) => q.kind === "job") === i,
          )
        : found.proposals.filter((p) => p.kind !== "job"),
    };
    const answer: ChatMessageInput =
      terminal.kind === "done"
        ? {
            id: answerId,
            role: "assistant",
            content: extracted?.content ?? terminal.text,
            ...(extracted && extracted.proposals.length > 0
              ? { proposals: extracted.proposals }
              : {}),
            at: this.#now(),
            status: "complete",
            ...(sent ? { sent } : {}),
            citations: citedRefs(terminal.text, selected).map((ref) => {
              const s = selected.find((x) => x.ref === ref) as SelectedContext;
              return { ref, kind: s.kind, id: s.id, title: clip(s.title) };
            }),
            model: terminal.model,
            cost_usd: terminal.cost_usd,
            tokens: terminal.tokens,
          }
        : {
            id: answerId,
            role: "assistant",
            content: text,
            at: this.#now(),
            status: terminal.reason === "cancelled" ? "cancelled" : "error",
            ...(terminal.reason === "cancelled"
              ? {}
              : { error: `${terminal.reason}: ${terminal.message}`.slice(0, 4000) }),
            ...(sent ? { sent } : {}),
          };
    let saved: ChatMessage;
    try {
      const c = await this.#o.store.append(conversationId, [answer]);
      saved = c.messages.at(-1) as ChatMessage;
    } catch (err) {
      this.#onError(err);
      saved = { status: "complete", ...answer } as ChatMessage;
    }
    try {
      await this.#o.audit.record({
        actor: OWNER,
        action: "chat.answered",
        outcome:
          terminal.kind === "done" ? "ok" : terminal.reason === "cancelled" ? "info" : "error",
        target: `chat:${conversationId}`,
        refs: { outputs: [`chat:${conversationId}/${answerId}`] },
        data: {
          status: saved.status,
          proposals: saved.proposals?.length ?? 0,
          ...(terminal.kind === "done"
            ? { model: terminal.model, cost_usd: terminal.cost_usd, tokens: terminal.tokens }
            : { reason: terminal.reason }),
        },
      });
    } catch (err) {
      this.#onError(err);
    }
    await this.#emit(chatMessageTopic, {
      conversation_id: conversationId,
      message_id: answerId,
      role: "assistant",
      status: saved.status,
    });
    return saved;
  }

  /** Asks every source, each within its time limit; a failing source is skipped and named. */
  async #gather(
    question: string,
    previous: string,
    signal: AbortSignal,
  ): Promise<{ selected: SelectedContext[]; failed: string[] }> {
    const sources = this.#o.sources?.() ?? [];
    const budget = this.#o.contextBudget ?? DEFAULT_CONTEXT_BUDGET;
    const query = {
      text: question,
      terms: queryTerms(question, previous),
      limit: Math.min(12, budget.maxItems),
    };
    const failed: string[] = [];
    const results = await Promise.all(
      sources.map(async (source) => {
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        signal.addEventListener("abort", onAbort, { once: true });
        const timer = this.#clock.setTimeout(
          () => controller.abort(),
          this.#o.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS,
        );
        try {
          const items = await Promise.race([
            source.search(query, controller.signal),
            new Promise<never>((_, reject) =>
              controller.signal.addEventListener(
                "abort",
                () => reject(new Error(`${source.label}: no answer in time`)),
                { once: true },
              ),
            ),
          ]);
          return items
            .filter((item) => validItem(source, item))
            .map((item) => ({ source: source.label, item }));
        } catch (err) {
          if (!signal.aborted) {
            failed.push(source.label);
            this.#onError(err);
          }
          return [];
        } finally {
          timer.cancel();
          signal.removeEventListener("abort", onAbort);
        }
      }),
    );
    return { selected: selectContext(results.flat(), budget), failed };
  }

  async #emit<S extends z.ZodType>(topic: Topic<S>, payload: z.input<S>): Promise<void> {
    if (!this.#bus) return;
    try {
      await this.#bus.publish(topic, payload);
    } catch (err) {
      this.#onError(err);
    }
  }

  #now(): string {
    return new Date(this.#clock.now()).toISOString();
  }
}

class CancelledBeforeSend extends Error {}

/** A source's item is used only if it has the shape the prompt expects and a kind the source owns. */
function validItem(source: ChatContextSource, item: ContextItem): boolean {
  return (
    typeof item === "object" &&
    item !== null &&
    source.kinds.includes(item.kind) &&
    CONTEXT_KIND.test(item.kind) &&
    typeof item.id === "string" &&
    item.id.length > 0 &&
    item.id.length <= CONTEXT_ID_MAX &&
    typeof item.title === "string" &&
    typeof item.text === "string" &&
    (item.relevance === "match" || item.relevance === "recent") &&
    typeof item.score === "number" &&
    Number.isFinite(item.score)
  );
}

function clip(title: string): string {
  return title.length <= 200 ? title : `${title.slice(0, 197)}...`;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
