import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.ts";
import { operationalShape } from "../entities/jobs.ts";
import { PRIORITIES } from "../entities/notes.ts";
import { JsonStore } from "../storage/json-store.ts";
import { KeyedLock } from "../util/keyed-lock.ts";

export const MAX_QUESTION_CHARS = 8000;
export const MAX_TITLE_CHARS = 80;
/** A conversation stops taking questions after this many messages. */
export const MAX_CONVERSATION_MESSAGES = 400;

const iso = z.iso.datetime({ offset: true });
const recordId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** A piece of workspace data that was sent with a question (filled by context sources, M2b-T02). */
export const chatSourceRefSchema = z.object({
  /** What the answer cited it by, for example `S1`. */
  ref: z
    .string()
    .regex(/^S\d{1,3}$/)
    .optional(),
  /** What it is, for example `note` or `job`. */
  kind: z.string().min(1).max(40),
  /** Its id in that kind. Same cap as CONTEXT_ID_MAX in context.ts. */
  id: z.string().min(1).max(600),
  title: z.string().max(200).optional(),
});
export type ChatSourceRef = z.output<typeof chatSourceRefSchema>;

/** What left the machine for one answer (F13: shows which sources were sent). */
export const chatSentSchema = z.object({
  to: z.string().min(1).max(100),
  model: z.string().min(1).max(100),
  /** Earlier messages of the conversation sent along. */
  history: z.number().int().min(0),
  sources: z.array(chatSourceRefSchema).max(200).default([]),
  /** Likely secrets replaced with `[redacted]` before sending (SPEC 9.6). */
  redacted: z.number().int().min(0).optional(),
});

export const PROPOSAL_KINDS = ["note", "work-item", "job", "reply"] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];
export const PROPOSAL_STATUSES = ["open", "accepted", "dismissed"] as const;
export const MAX_PROPOSAL_TITLE_CHARS = 200;
export const MAX_PROPOSAL_BODY_CHARS = 20_000;

/**
 * Something the answer suggests the owner do (F13, M2b-T03). Inert data:
 * only the owner's accept runs it. `body` is the note text, the work item's
 * description, the job's instructions, or the reply text.
 */
export const chatProposalSchema = z.object({
  id: z.string().regex(/^P\d{1,2}$/),
  kind: z.enum(PROPOSAL_KINDS),
  title: z.string().min(1).max(MAX_PROPOSAL_TITLE_CHARS),
  body: z.string().max(MAX_PROPOSAL_BODY_CHARS),
  /** Work items: `YYYY-MM-DD`. */
  due: z.iso.date().optional(),
  priority: z.enum(PRIORITIES).optional(),
  /** Replies: the source the reply answers. */
  target: chatSourceRefSchema.optional(),
  status: z.enum(PROPOSAL_STATUSES).default("open"),
  decided_at: iso.optional(),
  /** Accepted: what was made and where the UI opens it. */
  result: z.object({ ref: z.string().min(1).max(512), view: z.string().min(1).max(40) }).optional(),
});
export type ChatProposal = z.output<typeof chatProposalSchema>;
export type ChatProposalInput = z.input<typeof chatProposalSchema>;

export const chatMessageSchema = z.object({
  id: recordId,
  role: z.enum(["user", "assistant"]),
  content: z.string().max(400_000),
  at: iso,
  /** Assistant messages only: how the answer ended. */
  status: z.enum(["complete", "error", "cancelled"]).default("complete"),
  error: z.string().max(4000).optional(),
  /** User messages only: the owner checked "Make this a job". */
  as_job: z.boolean().optional(),
  sent: chatSentSchema.optional(),
  /** Sources the answer cites, in first-mention order (F13 AC1). */
  citations: z.array(chatSourceRefSchema).max(200).optional(),
  /** The model that answered, as it reported itself. */
  model: z.string().max(100).nullable().optional(),
  cost_usd: z.number().nonnegative().nullable().optional(),
  tokens: z.object({ input: z.number(), output: z.number() }).nullable().optional(),
  /** Suggested actions taken out of the answer text, each waiting for the owner. */
  proposals: z.array(chatProposalSchema).max(10).optional(),
});
export type ChatMessage = z.output<typeof chatMessageSchema>;
export type ChatMessageInput = z.input<typeof chatMessageSchema>;

export const conversationSchema = z.object({
  ...operationalShape,
  title: z.string().min(1).max(MAX_TITLE_CHARS),
  messages: z.array(chatMessageSchema).max(MAX_CONVERSATION_MESSAGES),
});
export type Conversation = z.output<typeof conversationSchema>;

export interface ConversationSummary {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  messages: number;
}

/** A conversation id that does not exist here (or belongs to another workspace). */
export class NoSuchConversationError extends Error {
  constructor(id: string) {
    super(`no such conversation: ${id}`);
    this.name = "NoSuchConversationError";
  }
}

export class NoSuchMessageError extends Error {
  constructor(id: string, messageId: string) {
    super(`no message ${messageId} in conversation ${id}`);
    this.name = "NoSuchMessageError";
  }
}

export class ConversationFullError extends Error {
  constructor(id: string) {
    super(`conversation ${id} is full; start a new one`);
    this.name = "ConversationFullError";
  }
}

/** A title from the first question: one line, trimmed, capped. */
export function titleFrom(question: string): string {
  const line = question.replace(/\s+/g, " ").trim();
  if (line.length === 0) return "New conversation";
  return line.length <= MAX_TITLE_CHARS ? line : `${line.slice(0, MAX_TITLE_CHARS - 3)}...`;
}

/**
 * One workspace's conversations, one JSON file each in `.deskos/chats/`
 * (F13). Deleting removes the file. Records stamped with another workspace
 * are never returned.
 */
export class ConversationStore {
  readonly workspaceId: string;
  readonly #store: JsonStore<typeof conversationSchema>;
  readonly #clock: Clock;
  readonly #newId: () => string;
  readonly #lock = new KeyedLock();

  constructor(opts: {
    /** The workspace's `.deskos` folder. */
    internalDir: string;
    workspaceId: string;
    clock?: Clock;
    newId?: () => string;
  }) {
    this.workspaceId = opts.workspaceId;
    this.#store = new JsonStore(path.join(opts.internalDir, "chats"), conversationSchema);
    this.#clock = opts.clock ?? systemClock;
    this.#newId = opts.newId ?? randomUUID;
  }

  /** Folder the conversation files live in. */
  get dir(): string {
    return this.#store.dir;
  }

  newId(): string {
    return this.#newId();
  }

  async create(title: string): Promise<Conversation> {
    const id = this.#newId();
    const now = this.#now();
    return this.#store.put(id, {
      id,
      workspace_id: this.workspaceId,
      created_at: now,
      updated_at: now,
      source: "user",
      title: titleFrom(title),
      messages: [],
    });
  }

  /** Undefined when absent, invalid id, or another workspace's. */
  async get(id: string): Promise<Conversation | undefined> {
    if (!recordId.safeParse(id).success) return undefined;
    const c = await this.#store.get(id);
    return c && c.workspace_id === this.workspaceId ? c : undefined;
  }

  async require(id: string): Promise<Conversation> {
    const c = await this.get(id);
    if (!c) throw new NoSuchConversationError(id);
    return c;
  }

  /** Newest first. Unreadable files are skipped and reported through `onSkip`. */
  async list(
    onSkip: (id: string, err: unknown) => void = () => {},
  ): Promise<ConversationSummary[]> {
    const out: ConversationSummary[] = [];
    for (const id of await this.#store.ids()) {
      try {
        const c = await this.get(id);
        if (!c) continue;
        out.push({
          id: c.id,
          title: c.title,
          created_at: c.created_at,
          updated_at: c.updated_at,
          messages: c.messages.length,
        });
      } catch (err) {
        onSkip(id, err);
      }
    }
    return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
  }

  /** Appends messages in one write. */
  append(id: string, messages: readonly ChatMessageInput[]): Promise<Conversation> {
    return this.#lock.run(id, async () => {
      const c = await this.require(id);
      if (c.messages.length + messages.length > MAX_CONVERSATION_MESSAGES) {
        throw new ConversationFullError(id);
      }
      return this.#store.put(id, {
        ...c,
        updated_at: this.#now(),
        messages: [...c.messages, ...messages.map((m) => chatMessageSchema.parse(m))],
      });
    });
  }

  /** Replaces one message in one write. `fn` gets the current message and returns the new one. */
  updateMessage(
    id: string,
    messageId: string,
    fn: (m: ChatMessage) => ChatMessageInput,
  ): Promise<ChatMessage> {
    return this.#lock.run(id, async () => {
      const c = await this.require(id);
      const at = c.messages.findIndex((m) => m.id === messageId);
      const current = c.messages[at];
      if (!current) throw new NoSuchMessageError(id, messageId);
      const next = chatMessageSchema.parse(fn(current));
      if (next.id !== current.id || next.role !== current.role) {
        throw new Error("a message keeps its id and role");
      }
      const messages = [...c.messages];
      messages[at] = next;
      await this.#store.put(id, { ...c, updated_at: this.#now(), messages });
      return next;
    });
  }

  /** True if it existed here and its file was removed. */
  delete(id: string): Promise<boolean> {
    return this.#lock.run(id, async () => {
      if (!(await this.get(id))) return false;
      return this.#store.delete(id);
    });
  }

  #now(): string {
    return new Date(this.#clock.now()).toISOString();
  }
}
