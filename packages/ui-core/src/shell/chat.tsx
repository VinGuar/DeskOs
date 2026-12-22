import {
  type FormEvent,
  Fragment,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type ChatMessageView,
  type ChatProposalView,
  type ChatSourceRefView,
  type ChatStatusView,
  type ConversationSummaryView,
  type ConversationView,
  type DaemonClient,
  DaemonError,
  type NoteView,
  type ProposalEditsInput,
  type ProposalOutcomeView,
  type Vocabulary,
} from "../api/client.ts";
import type { EventStream } from "../api/event-stream.ts";
import { formatTime } from "./views.tsx";

/**
 * Ask (F13, M2b-T04): the Chat view and the chat panel. Both show the same
 * conversations through one `ChatController`. Answers are shown as plain
 * text (no markup is rendered); citations and proposals are buttons the
 * owner clicks. Nothing here acts without that click.
 */

/** Same limit the daemon applies. */
export const MAX_QUESTION_CHARS = 8000;
const PRIORITIES = ["low", "normal", "high", "urgent"] as const;

const OPEN = /^[ \t]*:::[ \t]*proposal[ \t]+([A-Za-z-]+)[ \t]*$/;
const CLOSE = /^[ \t]*:::[ \t]*$/;
const CITE = /\[((?:S\d{1,3})(?:\s*,\s*S\d{1,3})*)\]/g;

/**
 * An answer as it streams, without proposal blocks: they show as proposal
 * cards once the answer is saved. A last line that may be the start of a
 * block is held back until it is complete.
 */
export function hideProposalBlocks(text: string): string {
  const lines = text.split("\n");
  const last = lines.pop() ?? "";
  const out: string[] = [];
  let inBlock = false;
  for (const line of lines) {
    if (inBlock) {
      if (CLOSE.test(line)) inBlock = false;
    } else if (OPEN.test(line)) inBlock = true;
    else out.push(line);
  }
  if (!inBlock && !/^[ \t]*:/.test(last)) out.push(last);
  return out.join("\n").replace(/\n+$/, "");
}

export type AnswerPart =
  | { kind: "text"; text: string }
  | { kind: "cite"; ref: string; source: ChatSourceRefView };

/** Answer text split around citations such as `[S1]` or `[S1, S3]`. Unknown refs stay text. */
export function answerParts(content: string, sources: readonly ChatSourceRefView[]): AnswerPart[] {
  const byRef = new Map<string, ChatSourceRefView>();
  for (const s of sources) if (s.ref !== undefined && !byRef.has(s.ref)) byRef.set(s.ref, s);
  const parts: AnswerPart[] = [];
  const text = (t: string) => {
    if (t.length === 0) return;
    const prev = parts.at(-1);
    if (prev?.kind === "text") prev.text += t;
    else parts.push({ kind: "text", text: t });
  };
  let at = 0;
  for (const m of content.matchAll(CITE)) {
    const refs = (m[1] ?? "").split(",").map((r) => r.trim());
    if (!refs.every((r) => byRef.has(r))) continue;
    text(content.slice(at, m.index));
    for (const ref of refs)
      parts.push({ kind: "cite", ref, source: byRef.get(ref) as ChatSourceRefView });
    at = m.index + m[0].length;
  }
  text(content.slice(at));
  return parts;
}

/** Everything a message can be cited by: what was sent, then the citations. */
export function messageSources(m: ChatMessageView): ChatSourceRefView[] {
  return [...(m.sent?.sources ?? []), ...(m.citations ?? [])];
}

/** One line on what left the machine for an answer (F13). */
export function sentSummary(sent: NonNullable<ChatMessageView["sent"]>): string {
  const n = sent.sources.length;
  const parts = [
    `Sent to ${sent.to} (${sent.model})`,
    n === 0 ? "no workspace data" : `${n} ${n === 1 ? "source" : "sources"}`,
    `${sent.history} earlier ${sent.history === 1 ? "message" : "messages"}`,
  ];
  if (sent.redacted) {
    parts.push(`${sent.redacted} likely ${sent.redacted === 1 ? "secret" : "secrets"} removed`);
  }
  return `${parts.join(", ")}.`;
}

/** Only the fields the owner changed. Empty strings clear optional fields. */
export function proposalEdits(
  p: ChatProposalView,
  draft: { title: string; body: string; due: string; priority: string },
): ProposalEditsInput {
  const edits: ProposalEditsInput = {};
  if (p.kind !== "reply" && draft.title.trim() !== p.title) edits.title = draft.title.trim();
  if (draft.body !== p.body) edits.body = draft.body;
  if (p.kind === "work-item") {
    if (draft.due !== (p.due ?? "")) edits.due = draft.due === "" ? null : draft.due;
    if (draft.priority !== (p.priority ?? "")) {
      edits.priority = draft.priority === "" ? null : draft.priority;
    }
  }
  return edits;
}

/** Words for the owner, from a failed chat call. */
export function chatErrorText(err: unknown): string {
  if (!(err instanceof DaemonError)) return "Request failed.";
  switch (err.code) {
    case "ai_disabled":
      return "AI is off for this workspace.";
    case "chat_busy":
      return "Still answering the last question. Wait or stop it.";
    case "conversation_full":
      return "This conversation is full. Start a new one.";
    case "proposal_decided":
      return "That suggestion was already decided.";
    case "proposal_not_possible":
      return "That suggestion cannot be done in this workspace.";
    case "unknown_proposal":
    case "unknown_conversation":
      return "That conversation no longer exists.";
    case "unknown_source":
    case "unknown_note":
    case "unknown_job":
      return "That source no longer exists.";
    case "bad_request":
      return "Check the text and try again.";
    default:
      return `Request failed (${err.code}).`;
  }
}

export interface ChatState {
  status: ChatStatusView | null;
  conversations: ConversationSummaryView[];
  openId: string | null;
  conversation: ConversationView | null;
  /** The daemon is still answering in the open conversation. */
  answering: boolean;
  /** The answer being written in the open conversation, as streamed so far. */
  streaming: string | null;
  /** A question is on its way. */
  sending: boolean;
  /** A proposal call is in flight, by `messageId/proposalId`. */
  deciding: string | null;
  error: string | null;
}

export interface ChatController {
  state: ChatState;
  /** Open a conversation, or null for a new one. */
  select(id: string | null): void;
  /** True when the question was taken. `asJob`: the owner checked "Make this a job". */
  ask(question: string, opts?: { asJob?: boolean }): Promise<boolean>;
  cancel(): void;
  remove(id: string): Promise<void>;
  accept(
    messageId: string,
    proposalId: string,
    edits?: ProposalEditsInput,
    opts?: { start?: boolean },
  ): Promise<ProposalOutcomeView | null>;
  dismiss(messageId: string, proposalId: string): Promise<void>;
  clearError(): void;
}

const EMPTY: ChatState = {
  status: null,
  conversations: [],
  openId: null,
  conversation: null,
  answering: false,
  streaming: null,
  sending: false,
  deciding: null,
  error: null,
};

/** A conversation is answering only while its last message is the question. */
function stillAnswering(c: ConversationView, answering: boolean): boolean {
  return answering && c.messages.at(-1)?.role === "user";
}

/**
 * Ask state for one workspace: conversations, the open one, and the answer
 * streaming into it. Streamed text is kept per conversation, so an answer
 * shows from its first piece even if the ask call returns after it.
 */
export function useChat(opts: {
  client: DaemonClient;
  stream: EventStream | null;
  workspaceId: string | null;
  /** For failures the shell handles itself (an expired token). */
  onUnauthorized: (err: unknown) => void;
  initial?: Partial<ChatState>;
}): ChatController {
  const { client, stream, workspaceId, onUnauthorized } = opts;
  const [state, setState] = useState<ChatState>({ ...EMPTY, ...opts.initial });
  const openRef = useRef<string | null>(state.openId);
  const streams = useRef(new Map<string, string>());
  const patch = useCallback((p: Partial<ChatState>) => setState((s) => ({ ...s, ...p })), []);

  const failed = useCallback(
    (err: unknown) => {
      if (err instanceof DaemonError && err.status === 401) onUnauthorized(err);
      else patch({ error: chatErrorText(err) });
    },
    [onUnauthorized, patch],
  );

  const loadList = useCallback(
    (ws: string) =>
      client.chats(ws).then((conversations) => {
        if (ws === workspaceId) patch({ conversations });
      }, failed),
    [client, workspaceId, patch, failed],
  );

  const loadOpen = useCallback(
    async (ws: string, id: string) => {
      try {
        const r = await client.chat(ws, id);
        if (openRef.current !== id) return;
        const answering = stillAnswering(r.conversation, r.answering);
        if (!answering) streams.current.delete(id);
        patch({
          conversation: r.conversation,
          answering,
          streaming: answering ? (streams.current.get(id) ?? "") : null,
        });
      } catch (err) {
        if (openRef.current !== id) return;
        if (err instanceof DaemonError && err.code === "unknown_conversation") {
          openRef.current = null;
          patch({ openId: null, conversation: null, answering: false, streaming: null });
        }
        failed(err);
      }
    },
    [client, patch, failed],
  );

  // Everything belongs to one workspace: switching starts over.
  useEffect(() => {
    openRef.current = null;
    streams.current.clear();
    setState((s) => ({ ...EMPTY, ...(workspaceId === null ? {} : { status: s.status }) }));
    if (workspaceId === null) return;
    client.chatStatus(workspaceId).then((status) => patch({ status }), failed);
    void loadList(workspaceId);
    if (!stream) return;
    return stream.subscribe(workspaceId, ["chat.*"], (event) => {
      const p = (event.payload ?? {}) as Record<string, unknown>;
      const conv = typeof p.conversation_id === "string" ? p.conversation_id : null;
      if (conv === null) return;
      if (event.topic === "chat.delta" && typeof p.text === "string") {
        const text = (streams.current.get(conv) ?? "") + p.text;
        streams.current.set(conv, text);
        if (openRef.current === conv) patch({ streaming: text, answering: true });
        return;
      }
      if (event.topic === "chat.message") {
        if (p.role === "assistant") streams.current.delete(conv);
        void loadList(workspaceId);
        if (openRef.current === conv) void loadOpen(workspaceId, conv);
        return;
      }
      if (event.topic === "chat.deleted") {
        streams.current.delete(conv);
        void loadList(workspaceId);
        if (openRef.current === conv) {
          openRef.current = null;
          patch({ openId: null, conversation: null, answering: false, streaming: null });
        }
      }
    });
  }, [client, stream, workspaceId, patch, failed, loadList, loadOpen]);

  const select = useCallback(
    (id: string | null) => {
      openRef.current = id;
      patch({ openId: id, conversation: null, answering: false, streaming: null, error: null });
      if (id !== null && workspaceId !== null) void loadOpen(workspaceId, id);
    },
    [workspaceId, patch, loadOpen],
  );

  const ask = useCallback(
    async (question: string, opts: { asJob?: boolean } = {}) => {
      if (workspaceId === null || question.trim().length === 0) return false;
      const into = openRef.current;
      patch({ sending: true, error: null });
      try {
        const r = await client.ask(workspaceId, question, into ?? undefined, opts);
        if (openRef.current !== into) return true;
        openRef.current = r.conversation_id;
        setState((s) => ({
          ...s,
          openId: r.conversation_id,
          answering: true,
          streaming: streams.current.get(r.conversation_id) ?? "",
          conversation:
            s.conversation && s.conversation.id === r.conversation_id
              ? { ...s.conversation, messages: [...s.conversation.messages, r.question] }
              : s.conversation,
        }));
        void loadOpen(workspaceId, r.conversation_id);
        void loadList(workspaceId);
        return true;
      } catch (err) {
        if (err instanceof DaemonError && err.code === "ai_disabled") {
          void client.chatStatus(workspaceId).then((status) => patch({ status }), failed);
        }
        failed(err);
        return false;
      } finally {
        patch({ sending: false });
      }
    },
    [client, workspaceId, patch, failed, loadOpen, loadList],
  );

  const cancel = useCallback(() => {
    const id = openRef.current;
    if (workspaceId === null || id === null) return;
    client.cancelChat(workspaceId, id).catch(failed);
  }, [client, workspaceId, failed]);

  const remove = useCallback(
    async (id: string) => {
      if (workspaceId === null) return;
      try {
        await client.deleteChat(workspaceId, id);
        streams.current.delete(id);
        if (openRef.current === id) {
          openRef.current = null;
          patch({ openId: null, conversation: null, answering: false, streaming: null });
        }
      } catch (err) {
        failed(err);
      } finally {
        await loadList(workspaceId);
      }
    },
    [client, workspaceId, patch, failed, loadList],
  );

  const accept = useCallback(
    async (
      messageId: string,
      proposalId: string,
      edits?: ProposalEditsInput,
      opts: { start?: boolean } = {},
    ) => {
      const id = openRef.current;
      if (workspaceId === null || id === null) return null;
      patch({ deciding: `${messageId}/${proposalId}`, error: null });
      try {
        return await client.acceptProposal(workspaceId, id, messageId, proposalId, edits, opts);
      } catch (err) {
        failed(err);
        return null;
      } finally {
        patch({ deciding: null });
        await loadOpen(workspaceId, id);
      }
    },
    [client, workspaceId, patch, failed, loadOpen],
  );

  const dismiss = useCallback(
    async (messageId: string, proposalId: string) => {
      const id = openRef.current;
      if (workspaceId === null || id === null) return;
      patch({ deciding: `${messageId}/${proposalId}`, error: null });
      try {
        await client.dismissProposal(workspaceId, id, messageId, proposalId);
      } catch (err) {
        failed(err);
      } finally {
        patch({ deciding: null });
        await loadOpen(workspaceId, id);
      }
    },
    [client, workspaceId, patch, failed, loadOpen],
  );

  const clearError = useCallback(() => patch({ error: null }), [patch]);

  return { state, select, ask, cancel, remove, accept, dismiss, clearError };
}

/** Words for the things proposals make, from the workspace's packs. */
export interface ChatLabels {
  job: string;
  workItem: string;
}

export function chatLabels(vocabulary: Vocabulary | null | undefined): ChatLabels {
  return {
    job: vocabulary?.job?.singular ?? "Job",
    workItem: vocabulary?.work_item?.singular ?? "Work item",
  };
}

export interface ChatThreadProps {
  chat: ChatController;
  labels: ChatLabels;
  /** Makes element ids unique when the view and the panel are both shown. */
  idPrefix: string;
  onOpenSource: (source: ChatSourceRefView) => void;
  onOpenResult: (result: { ref: string; view: string }) => void;
  /** Where a started job stands now, in words, or null when it is not known here. */
  jobStatus?: (jobId: string) => string | null;
  composerRef?: RefObject<HTMLTextAreaElement | null>;
}

/** The open conversation and the box to ask in. */
export function ChatThread(props: ChatThreadProps): ReactNode {
  const { chat, labels } = props;
  const s = chat.state;
  const messages = s.conversation?.messages ?? [];
  const off = s.status !== null && !s.status.enabled;
  const end = useRef<HTMLLIElement>(null);
  const lastLength = messages.length + (s.streaming?.length ?? 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the thread grows
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "nearest" });
  }, [lastLength]);

  // A job card starts its job; every other card does its one thing.
  const accept = (m: ChatMessageView, p: ChatProposalView, edits?: ProposalEditsInput) =>
    chat.accept(m.id, p.id, edits, p.kind === "job" ? { start: true } : {});

  return (
    <div className="dk-chat-thread">
      {off ? (
        <p className="dk-banner" role="status">
          {s.status?.reason ?? "AI is off for this workspace."}
        </p>
      ) : null}
      {s.error ? (
        <p className="dk-error" role="alert">
          {s.error}
        </p>
      ) : null}
      {messages.length === 0 && s.streaming === null ? (
        <p className="dk-muted dk-chat-empty">
          {`Ask, plan, or think out loud. To hand work to an agent, check "Make this a ${labels.job.toLowerCase()}" and say what you want done. Nothing changes without your click.`}
        </p>
      ) : (
        <ol className="dk-thread" aria-label="Conversation">
          {messages.map((m) =>
            m.role === "user" ? (
              <li key={m.id} className="dk-msg dk-msg-user" data-role="user">
                {m.as_job ? <p className="dk-msg-meta">{`${labels.job} request`}</p> : null}
                <p className="dk-msg-text">{m.content}</p>
              </li>
            ) : (
              <AnswerView
                key={m.id}
                message={m}
                labels={labels}
                deciding={s.deciding}
                onOpenSource={props.onOpenSource}
                onOpenResult={props.onOpenResult}
                {...(props.jobStatus ? { jobStatus: props.jobStatus } : {})}
                onAccept={(p, edits) => void accept(m, p, edits)}
                onDismiss={(p) => void chat.dismiss(m.id, p.id)}
              />
            ),
          )}
          {s.streaming !== null ? (
            <li className="dk-msg dk-msg-assistant" data-role="assistant" data-status="streaming">
              <p className="dk-msg-text">{hideProposalBlocks(s.streaming) || "Thinking..."}</p>
            </li>
          ) : null}
          <li ref={end} className="dk-thread-end" aria-hidden="true" />
        </ol>
      )}
      <p className="dk-visually-hidden" role="status">
        {s.answering ? "Answering" : ""}
      </p>
      <Composer
        id={`${props.idPrefix}-question`}
        disabled={off}
        answering={s.answering}
        sending={s.sending}
        jobLabel={labels.job}
        onAsk={chat.ask}
        onCancel={chat.cancel}
        {...(props.composerRef ? { inputRef: props.composerRef } : {})}
      />
    </div>
  );
}

function Composer(props: {
  id: string;
  disabled: boolean;
  answering: boolean;
  sending: boolean;
  jobLabel: string;
  onAsk: (question: string, opts: { asJob?: boolean }) => Promise<boolean>;
  onCancel: () => void;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
}): ReactNode {
  const [text, setText] = useState("");
  const [asJob, setAsJob] = useState(false);
  const blocked = props.disabled || props.answering || props.sending;
  const job = props.jobLabel.toLowerCase();
  const send = async () => {
    if (blocked || text.trim().length === 0) return;
    if (await props.onAsk(text, asJob ? { asJob: true } : {})) {
      setText("");
      // Back to conversation: each job is asked for on purpose.
      setAsJob(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send();
  };
  return (
    <form className="dk-composer" onSubmit={submit} aria-label="Ask">
      <label htmlFor={props.id} className="dk-visually-hidden">
        {asJob ? `Describe the ${job}` : "Ask about this workspace"}
      </label>
      <textarea
        id={props.id}
        ref={props.inputRef}
        className="dk-input dk-textarea"
        rows={3}
        maxLength={MAX_QUESTION_CHARS}
        placeholder={
          props.disabled
            ? "Ask is off for this workspace"
            : asJob
              ? `What should the agent do? The ${job} is drafted for you to start.`
              : "Ask, plan, or think out loud"
        }
        disabled={props.disabled}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div className="dk-actions">
        <label className="dk-check">
          <input
            type="checkbox"
            checked={asJob}
            disabled={props.disabled}
            onChange={(e) => setAsJob(e.target.checked)}
          />
          {`Make this a ${job}`}
        </label>
        {props.answering ? (
          <button type="button" className="dk-button dk-danger" onClick={props.onCancel}>
            Stop
          </button>
        ) : null}
        <button
          type="submit"
          className="dk-button dk-primary"
          disabled={blocked || text.trim().length === 0}
        >
          Send
        </button>
      </div>
    </form>
  );
}

function AnswerView(props: {
  message: ChatMessageView;
  labels: ChatLabels;
  deciding: string | null;
  onOpenSource: (source: ChatSourceRefView) => void;
  onOpenResult: (result: { ref: string; view: string }) => void;
  jobStatus?: (jobId: string) => string | null;
  onAccept: (p: ChatProposalView, edits?: ProposalEditsInput) => void;
  onDismiss: (p: ChatProposalView) => void;
}): ReactNode {
  const m = props.message;
  const parts = answerParts(m.content, messageSources(m));
  const cited = m.citations ?? [];
  return (
    <li className="dk-msg dk-msg-assistant" data-role="assistant" data-status={m.status}>
      {m.content.trim().length > 0 ? (
        <p className="dk-msg-text">
          {parts.map((p, i) =>
            p.kind === "text" ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: parts never reorder
              <span key={i}>{p.text}</span>
            ) : (
              <button
                // biome-ignore lint/suspicious/noArrayIndexKey: parts never reorder
                key={i}
                type="button"
                className="dk-cite"
                title={p.source.title ?? p.source.id}
                aria-label={`Source ${p.ref}: ${p.source.title ?? p.source.id}`}
                onClick={() => props.onOpenSource(p.source)}
              >
                {p.ref}
              </button>
            ),
          )}
        </p>
      ) : null}
      {m.status === "error" ? (
        <p className="dk-error">{`The answer failed: ${m.error ?? "unknown error"}`}</p>
      ) : m.status === "cancelled" ? (
        <p className="dk-muted">Stopped.</p>
      ) : null}
      {cited.length > 0 ? (
        <ul className="dk-sources" aria-label="Sources">
          {cited.map((c) => (
            <li key={`${c.kind}:${c.id}`}>
              <button type="button" className="dk-link" onClick={() => props.onOpenSource(c)}>
                {c.ref ? `${c.ref} ${c.title ?? c.id}` : (c.title ?? c.id)}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {(m.proposals ?? []).map((p) => (
        <ProposalCard
          key={p.id}
          proposal={p}
          labels={props.labels}
          busy={props.deciding === `${m.id}/${p.id}`}
          onAccept={(edits) => props.onAccept(p, edits)}
          onDismiss={() => props.onDismiss(p)}
          onOpenResult={props.onOpenResult}
          {...(props.jobStatus ? { jobStatus: props.jobStatus } : {})}
        />
      ))}
      {m.sent ? (
        <details className="dk-sent">
          <summary>What was sent</summary>
          <p className="dk-muted">{sentSummary(m.sent)}</p>
          {m.sent.sources.length > 0 ? (
            <ul className="dk-list">
              {m.sent.sources.map((src) => (
                <li key={`${src.kind}:${src.id}`}>
                  {`${src.ref ? `${src.ref} ` : ""}${src.kind}: ${src.title ?? src.id}`}
                </li>
              ))}
            </ul>
          ) : null}
        </details>
      ) : null}
    </li>
  );
}

function kindLabel(kind: string, labels: ChatLabels): string {
  if (kind === "note") return "Note";
  if (kind === "work-item") return labels.workItem;
  if (kind === "job") return labels.job;
  if (kind === "reply") return "Reply draft";
  return kind;
}

function acceptLabel(kind: string, labels: ChatLabels): string {
  if (kind === "note") return "Save note";
  if (kind === "work-item") return `Create ${labels.workItem.toLowerCase()}`;
  if (kind === "job") return `Start ${labels.job.toLowerCase()}`;
  if (kind === "reply") return "Draft reply";
  return "Accept";
}

function doneText(p: ChatProposalView, labels: ChatLabels): string {
  if (p.kind === "note") return "Saved as a note.";
  if (p.kind === "work-item") return `${labels.workItem} created.`;
  if (p.kind === "reply")
    return "Draft is waiting in Approvals. Nothing is sent until you approve it.";
  if (p.kind === "job") return `${labels.job} started.`;
  return "Done.";
}

export function ProposalCard(props: {
  proposal: ChatProposalView;
  labels: ChatLabels;
  busy: boolean;
  onAccept: (edits?: ProposalEditsInput) => void;
  onDismiss: () => void;
  onOpenResult: (result: { ref: string; view: string }) => void;
  jobStatus?: (jobId: string) => string | null;
}): ReactNode {
  const p = props.proposal;
  const { labels } = props;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({
    title: p.title,
    body: p.body,
    due: p.due ?? "",
    priority: p.priority ?? "",
  });
  const set = (key: keyof typeof draft) => (e: { target: { value: string } }) =>
    setDraft((d) => ({ ...d, [key]: e.target.value }));
  const field = `proposal-${p.id}`;
  const name = `${kindLabel(p.kind, labels)}: ${p.kind === "reply" ? (p.target?.title ?? p.title) : p.title}`;
  return (
    <section className="dk-card dk-proposal" aria-label={`Suggestion: ${name}`} data-kind={p.kind}>
      <h3 className="dk-proposal-title">{name}</h3>
      {p.kind === "work-item" && (p.due || p.priority) ? (
        <p className="dk-muted">
          {[p.due ? `Due ${p.due}` : "", p.priority ? `Priority ${p.priority}` : ""]
            .filter(Boolean)
            .join(", ")}
        </p>
      ) : null}
      {editing && p.status === "open" ? (
        <form
          aria-label={`Edit ${name}`}
          onSubmit={(e) => {
            e.preventDefault();
            props.onAccept(proposalEdits(p, draft));
            setEditing(false);
          }}
        >
          {p.kind !== "reply" ? (
            <>
              <label htmlFor={`${field}-title`}>Title</label>
              <input
                id={`${field}-title`}
                className="dk-input"
                maxLength={200}
                value={draft.title}
                onChange={set("title")}
              />
            </>
          ) : null}
          <label htmlFor={`${field}-body`}>Text</label>
          <textarea
            id={`${field}-body`}
            className="dk-input dk-textarea"
            rows={5}
            maxLength={20_000}
            value={draft.body}
            onChange={set("body")}
          />
          {p.kind === "work-item" ? (
            <>
              <label htmlFor={`${field}-due`}>Due</label>
              <input
                id={`${field}-due`}
                className="dk-input"
                type="date"
                value={draft.due}
                onChange={set("due")}
              />
              <label htmlFor={`${field}-priority`}>Priority</label>
              <select
                id={`${field}-priority`}
                className="dk-input"
                value={draft.priority}
                onChange={set("priority")}
              >
                <option value="">None</option>
                {PRIORITIES.map((x) => (
                  <option key={x} value={x}>
                    {x}
                  </option>
                ))}
              </select>
            </>
          ) : null}
          <div className="dk-actions">
            <button type="submit" className="dk-button dk-primary" disabled={props.busy}>
              {acceptLabel(p.kind, labels)}
            </button>
            <button type="button" className="dk-button" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          {p.kind === "job" ? <p className="dk-msg-meta">What the agent will be told</p> : null}
          <p className="dk-proposal-body">{p.body}</p>
          {p.kind === "job" && p.status === "open" ? (
            <p className="dk-muted">
              It works in a sandbox copy. Nothing lands in your project until you approve it.
            </p>
          ) : null}
        </>
      )}
      {p.status === "open" && !editing ? (
        <div className="dk-actions">
          <button
            type="button"
            className="dk-button dk-primary"
            disabled={props.busy}
            onClick={() => props.onAccept()}
          >
            {acceptLabel(p.kind, labels)}
          </button>
          <button type="button" className="dk-button" onClick={() => setEditing(true)}>
            Edit
          </button>
          <button
            type="button"
            className="dk-button"
            disabled={props.busy}
            onClick={props.onDismiss}
          >
            Dismiss
          </button>
        </div>
      ) : p.status === "accepted" ? (
        <p className="dk-proposal-done" data-testid="proposal-status">
          {p.kind === "job" && p.result
            ? (props.jobStatus?.(p.result.ref) ?? doneText(p, labels))
            : doneText(p, labels)}{" "}
          {p.result ? (
            <button
              type="button"
              className="dk-link"
              onClick={() => props.onOpenResult(p.result as { ref: string; view: string })}
            >
              {p.kind === "job" ? `Open ${labels.job.toLowerCase()}` : "Open"}
            </button>
          ) : null}
        </p>
      ) : p.status === "dismissed" ? (
        <p className="dk-muted" data-testid="proposal-status">
          Dismissed.
        </p>
      ) : null}
    </section>
  );
}

/** Past conversations with open and delete. Delete asks once more before it removes the file. */
export function ConversationList(props: {
  conversations: readonly ConversationSummaryView[];
  openId: string | null;
  onOpen: (id: string | null) => void;
  onDelete: (id: string) => void;
}): ReactNode {
  const [confirming, setConfirming] = useState<string | null>(null);
  return (
    <nav className="dk-chat-list" aria-label="Conversations">
      <button type="button" className="dk-button dk-primary" onClick={() => props.onOpen(null)}>
        New conversation
      </button>
      {props.conversations.length === 0 ? (
        <p className="dk-muted">No conversations yet.</p>
      ) : (
        <ul className="dk-list">
          {props.conversations.map((c) => (
            <li key={c.id} className="dk-chat-item" data-chat-id={c.id}>
              <button
                type="button"
                className="dk-link"
                aria-current={c.id === props.openId ? "true" : undefined}
                onClick={() => props.onOpen(c.id)}
              >
                {c.title}
              </button>
              <time className="dk-muted" dateTime={c.updated_at}>
                {formatTime(c.updated_at)}
              </time>
              {confirming === c.id ? (
                <span className="dk-actions">
                  <button
                    type="button"
                    className="dk-button dk-danger"
                    onClick={() => {
                      setConfirming(null);
                      props.onDelete(c.id);
                    }}
                  >
                    Delete for good
                  </button>
                  <button type="button" className="dk-button" onClick={() => setConfirming(null)}>
                    Keep
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="dk-button"
                  aria-label={`Delete ${c.title}`}
                  onClick={() => setConfirming(c.id)}
                >
                  Delete
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
}

/** The Chat view in the rail: conversation list beside the open conversation. */
export function ChatView(props: Omit<ChatThreadProps, "idPrefix">): ReactNode {
  const s = props.chat.state;
  return (
    <section className="dk-chat" aria-label="Chat">
      <ConversationList
        conversations={s.conversations}
        openId={s.openId}
        onOpen={props.chat.select}
        onDelete={(id) => void props.chat.remove(id)}
      />
      <ChatThread {...props} idPrefix="chat-view" />
    </section>
  );
}

/**
 * The chat panel over any view (F13 AC6). Not modal: the view underneath
 * stays usable, so a citation opens there beside the conversation.
 */
export function ChatPanel(
  props: Omit<ChatThreadProps, "idPrefix"> & { onClose: () => void; onOpenView: () => void },
): ReactNode {
  const s = props.chat.state;
  return (
    <aside className="dk-chat-panel" aria-label="Ask panel">
      <header className="dk-chat-panel-head">
        <h2 className="dk-chat-panel-title">Ask</h2>
        <label className="dk-visually-hidden" htmlFor="chat-panel-pick">
          Conversation
        </label>
        <select
          id="chat-panel-pick"
          className="dk-input"
          value={s.openId ?? ""}
          onChange={(e) => props.chat.select(e.target.value === "" ? null : e.target.value)}
        >
          <option value="">New conversation</option>
          {s.conversations.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
        <button type="button" className="dk-button" onClick={props.onOpenView}>
          Full view
        </button>
        <button type="button" className="dk-button" onClick={props.onClose}>
          Close <kbd>Esc</kbd>
        </button>
      </header>
      <ChatThread {...props} idPrefix="chat-panel" />
    </aside>
  );
}

/** A note or work item opened from a citation or an accepted proposal. Read only. */
export function NoteSourceView(props: {
  note: NoteView | null;
  error: string | null;
  onBack: () => void;
}): ReactNode {
  const n = props.note;
  return (
    <section className="dk-source" aria-label="Source">
      <button type="button" className="dk-button" onClick={props.onBack}>
        Back
      </button>
      {props.error ? (
        <p className="dk-error" role="alert">
          {props.error}
        </p>
      ) : n === null ? (
        <p className="dk-muted">Loading...</p>
      ) : (
        <article className="dk-card">
          <h2>{n.title}</h2>
          <p className="dk-muted dk-mono">{n.path}</p>
          <dl className="dk-facts">
            {Object.entries(n.fields)
              .filter(([k]) => k !== "title")
              .map(([k, v]) => (
                <Fragment key={k}>
                  <dt>{k}</dt>
                  <dd>{typeof v === "string" ? v : JSON.stringify(v)}</dd>
                </Fragment>
              ))}
          </dl>
          <pre className="dk-pre dk-note-body">{n.body}</pre>
          {n.truncated ? <p className="dk-muted">Cut short: the note is very long.</p> : null}
        </article>
      )}
    </section>
  );
}
