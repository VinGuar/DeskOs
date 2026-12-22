import { z } from "zod";
import type { AuditActor, AuditLog } from "../audit/audit-log.ts";
import { type Clock, systemClock } from "../clock.ts";
import { defineTopic, type EventBus, type Topic, type WorkspaceBus } from "../events/bus.ts";
import type { ChatModel, ChatModelEvent, ChatModelMessage } from "./chat-model.ts";
import {
  type ChatMessage,
  type ChatMessageInput,
  type Conversation,
  type ConversationStore,
  type ConversationSummary,
  MAX_QUESTION_CHARS,
} from "./conversation-store.ts";
import { CHAT_SYSTEM_PROMPT } from "./prompt.ts";

/** Earlier messages sent with a question, newest first until this many characters. */
export const DEFAULT_HISTORY_CHARS = 24_000;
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

/** The workspace's AI switch is off (SPEC 9.8). No model was called. */
export class AiDisabledError extends Error {
  readonly code = "ai_disabled";
  constructor() {
    super(
      "AI is off for this workspace, so Ask sends nothing to a model. Turn AI on for this workspace to use it.",
    );
    this.name = "AiDisabledError";
  }
}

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
      reason: enabled ? null : new AiDisabledError().message,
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
    const question = input.question.trim();
    if (question.length === 0) throw new InvalidQuestionError("question is empty");
    if (question.length > MAX_QUESTION_CHARS) {
      throw new InvalidQuestionError(`question is longer than ${MAX_QUESTION_CHARS} characters`);
    }
    if (!this.#o.aiEnabled()) {
      await this.#o.audit.record({
        actor: OWNER,
        action: "chat.refused",
        outcome: "denied",
        ...(input.conversationId ? { target: `chat:${input.conversationId}` } : {}),
        data: { reason: "ai_disabled" },
      });
      throw new AiDisabledError();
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
        { id: userId, role: "user", content: question, at: this.#now() },
      ]);
      const questionMessage = updated.messages.at(-1) as ChatMessage;
      const answerId = this.#o.store.newId();
      const sent = {
        to: this.#o.model.label,
        model: this.#o.modelName ?? "default",
        history: history.length,
        sources: [],
      };
      // Recorded before anything leaves the machine (SPEC 9.3, 9.8).
      await this.#o.audit.record({
        actor: OWNER,
        action: "chat.sent",
        outcome: "ok",
        target: `chat:${conversation.id}`,
        refs: { inputs: [`chat:${conversation.id}/${userId}`] },
        data: {
          answer_id: answerId,
          to: sent.to,
          model: sent.model,
          history: history.length,
          chars: question.length + history.reduce((n, m) => n + m.content.length, 0),
          sources: [],
        },
      });
      await this.#emit(chatMessageTopic, {
        conversation_id: conversation.id,
        message_id: userId,
        role: "user",
        status: "complete",
      });

      const id = conversation.id;
      started = true;
      const done = this.#answer(
        id,
        answerId,
        [...history, { role: "user", content: question }],
        sent,
        controller.signal,
      ).finally(() => {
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

  async #answer(
    conversationId: string,
    answerId: string,
    messages: ChatModelMessage[],
    sent: ChatMessageInput["sent"],
    signal: AbortSignal,
  ): Promise<ChatMessage> {
    let text = "";
    let terminal: Extract<ChatModelEvent, { kind: "done" | "error" }> | null = null;
    try {
      const stream = this.#o.model.complete(
        {
          system: CHAT_SYSTEM_PROMPT,
          messages,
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
      terminal = { kind: "error", reason: "crashed", message: messageOf(err) };
    }
    if (!terminal) {
      terminal = signal.aborted
        ? { kind: "error", reason: "cancelled", message: "cancelled" }
        : { kind: "error", reason: "crashed", message: "the model stopped without an answer" };
    }
    if (terminal.kind === "error" && signal.aborted) {
      terminal = { kind: "error", reason: "cancelled", message: "cancelled" };
    }

    const answer: ChatMessageInput =
      terminal.kind === "done"
        ? {
            id: answerId,
            role: "assistant",
            content: terminal.text,
            at: this.#now(),
            status: "complete",
            ...(sent ? { sent } : {}),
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

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
