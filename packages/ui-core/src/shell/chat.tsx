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
  type SyncedItemView,
  type Vocabulary,
} from "../api/client.ts";
import type { EventStream } from "../api/event-stream.ts";
import { withArticle } from "./format.ts";
import { Icon, type IconName } from "./icons.tsx";
import { type CitationRenderer, Markdown } from "./markdown.tsx";
import { JobState } from "./ui.tsx";

/**
 * Ask (F13): the conversation on Home and the Ask panel over any view. Both
 * show the same conversations through one `ChatController`. Answers render
 * as Markdown through React elements only (no HTML); citations and
 * proposals are buttons the owner clicks. Nothing here acts without that
 * click.
 */

/** Same limit the daemon applies. */
export const MAX_QUESTION_CHARS = 8000;
const PRIORITIES = ["low", "normal", "high", "urgent"] as const;

const OPEN = /^[ \t]*:::[ \t]*proposal[ \t]+([A-Za-z-]+)[ \t]*$/;
const CLOSE = /^[ \t]*:::[ \t]*$/;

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

/** Everything a message can be cited by: what was sent, then the citations. */
export function messageSources(m: ChatMessageView): ChatSourceRefView[] {
  return [...(m.sent?.sources ?? []), ...(m.citations ?? [])];
}

/**
 * Citation buttons for `[S1]` or `[S1, S3]`, only when every ref in the
 * group was sent with the question; otherwise the text stays as written.
 */
export function citationRenderer(
  sources: readonly ChatSourceRefView[],
  onOpen: (source: ChatSourceRefView) => void,
): CitationRenderer {
  const byRef = new Map<string, ChatSourceRefView>();
  for (const s of sources) if (s.ref !== undefined && !byRef.has(s.ref)) byRef.set(s.ref, s);
  return (refs, key) => {
    if (!refs.every((r) => byRef.has(r))) return null;
    return (
      <Fragment key={key}>
        {refs.map((ref) => {
          const src = byRef.get(ref) as ChatSourceRefView;
          const name = src.title ?? src.id;
          return (
            <button
              key={ref}
              type="button"
              className="dk-cite"
              title={name}
              aria-label={`Source ${ref}: ${name}`}
              onClick={() => onOpen(src)}
            >
              {ref.slice(1)}
            </button>
          );
        })}
      </Fragment>
    );
  };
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
  jobs: string;
  workItem: string;
}

export function chatLabels(vocabulary: Vocabulary | null | undefined): ChatLabels {
  return {
    job: vocabulary?.job?.singular ?? "Job",
    jobs: vocabulary?.job?.plural ?? "Jobs",
    workItem: vocabulary?.work_item?.singular ?? "Work item",
  };
}

/** Questions offered on an empty conversation. */
export function starterQuestions(labels: ChatLabels): string[] {
  return [
    "What needs my attention?",
    `Summarize my recent ${labels.jobs.toLowerCase()}`,
    "Plan my next steps",
  ];
}

function sourceIcon(kind: string): IconName {
  if (kind === "job") return "jobs";
  if (kind === "work-item") return "task";
  if (kind === "message") return "chat";
  return "file";
}

export interface ChatThreadProps {
  chat: ChatController;
  labels: ChatLabels;
  /** Makes element ids unique when Home and the panel are both shown. */
  idPrefix: string;
  onOpenSource: (source: ChatSourceRefView) => void;
  onOpenResult: (result: { ref: string; view: string }) => void;
  /** Where a started job stands now (its state), or null when it is not known here. */
  jobState?: (jobId: string) => string | null;
  composerRef?: RefObject<HTMLTextAreaElement | null>;
}

/** The open conversation and the box to ask in. */
export function ChatThread(props: ChatThreadProps): ReactNode {
  const { chat, labels } = props;
  const s = chat.state;
  const messages = s.conversation?.messages ?? [];
  const off = s.status !== null && !s.status.enabled;
  // A conversation that is still loading is not empty: keep the hero away.
  const empty =
    s.streaming === null && messages.length === 0 && (s.openId === null || s.conversation !== null);
  const end = useRef<HTMLLIElement>(null);
  const lastLength = messages.length + (s.streaming?.length ?? 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the thread grows
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "nearest" });
  }, [lastLength]);

  // A job card starts its job; every other card does its one thing.
  const accept = (m: ChatMessageView, p: ChatProposalView, edits?: ProposalEditsInput) =>
    chat.accept(m.id, p.id, edits, p.kind === "job" ? { start: true } : {});
  const streamed = s.streaming === null ? "" : hideProposalBlocks(s.streaming);

  return (
    <div className="dk-chat-thread" data-empty={empty ? "true" : undefined}>
      {off || s.error ? (
        <div className="dk-chat-notices">
          {off ? (
            <p className="dk-callout" role="status">
              <Icon name="info" />
              <span>{s.status?.reason ?? "AI is off for this workspace."}</span>
            </p>
          ) : null}
          {s.error ? (
            <p className="dk-callout" data-tone="danger" role="alert">
              <Icon name="alert" />
              <span>{s.error}</span>
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="dk-thread-scroll">
        {empty ? (
          <div className="dk-hero">
            <h2 className="dk-hero-title">Ask about your work</h2>
            <p className="dk-hero-text">
              Answers come from this workspace and show their sources. Turn on Agent to hand off a
              task.
            </p>
          </div>
        ) : (
          <ol className="dk-thread" aria-label="Conversation">
            {messages.map((m) =>
              m.role === "user" ? (
                <li key={m.id} className="dk-msg dk-msg-user" data-role="user">
                  {m.as_job ? (
                    <span className="dk-msg-tag">
                      <Icon name="bolt" />
                      {`${labels.job} request`}
                    </span>
                  ) : null}
                  {m.content}
                </li>
              ) : (
                <AnswerView
                  key={m.id}
                  message={m}
                  labels={labels}
                  deciding={s.deciding}
                  onOpenSource={props.onOpenSource}
                  onOpenResult={props.onOpenResult}
                  {...(props.jobState ? { jobState: props.jobState } : {})}
                  onAccept={(p, edits) => void accept(m, p, edits)}
                  onDismiss={(p) => void chat.dismiss(m.id, p.id)}
                />
              ),
            )}
            {s.streaming !== null ? (
              <li className="dk-msg dk-msg-assistant" data-role="assistant" data-status="streaming">
                {streamed ? (
                  <Markdown className="dk-answer" text={streamed} />
                ) : (
                  <p className="dk-thinking">
                    <i aria-hidden="true" />
                    <i aria-hidden="true" />
                    <i aria-hidden="true" />
                    Thinking
                  </p>
                )}
              </li>
            ) : null}
            <li ref={end} className="dk-thread-end" aria-hidden="true" />
          </ol>
        )}
      </div>
      <p className="dk-visually-hidden" role="status">
        {s.answering ? "Answering" : ""}
      </p>
      <div className="dk-composer-wrap">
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
      {empty ? (
        <div className="dk-starters">
          {starterQuestions(labels).map((q) => (
            <button
              key={q}
              type="button"
              className="dk-starter"
              disabled={off || s.sending}
              onClick={() => void chat.ask(q)}
            >
              {q}
            </button>
          ))}
        </div>
      ) : null}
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
    <form
      className="dk-composer"
      data-agent={asJob ? "true" : undefined}
      onSubmit={submit}
      aria-label="Ask"
    >
      <label htmlFor={props.id} className="dk-visually-hidden">
        {asJob ? `Describe the ${job}` : "Ask about this workspace"}
      </label>
      <textarea
        id={props.id}
        ref={props.inputRef}
        className="dk-composer-input"
        rows={1}
        maxLength={MAX_QUESTION_CHARS}
        placeholder={
          props.disabled
            ? "Ask is off for this workspace"
            : asJob
              ? "Describe what the agent should do"
              : "Ask anything about your work"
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
      <div className="dk-composer-bar">
        <label
          className="dk-toggle"
          title={`Make this ${withArticle(job)}: the assistant drafts it and you start it`}
        >
          <input
            type="checkbox"
            checked={asJob}
            disabled={props.disabled}
            onChange={(e) => setAsJob(e.target.checked)}
          />
          <Icon name="bolt" />
          <span>Agent</span>
        </label>
        {asJob ? (
          <span className="dk-composer-hint">{`Drafts ${withArticle(job)} for you to review and start`}</span>
        ) : null}
        {props.answering ? (
          <button
            type="button"
            className="dk-round dk-round-stop"
            aria-label="Stop"
            title="Stop"
            onClick={props.onCancel}
          >
            <Icon name="stop" />
          </button>
        ) : null}
        <button
          type="submit"
          className="dk-round"
          aria-label="Send"
          title="Send"
          disabled={blocked || text.trim().length === 0}
        >
          <Icon name="send" />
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
  jobState?: (jobId: string) => string | null;
  onAccept: (p: ChatProposalView, edits?: ProposalEditsInput) => void;
  onDismiss: (p: ChatProposalView) => void;
}): ReactNode {
  const m = props.message;
  const cited = m.citations ?? [];
  return (
    <li className="dk-msg dk-msg-assistant" data-role="assistant" data-status={m.status}>
      {m.content.trim().length > 0 ? (
        <Markdown
          className="dk-answer"
          text={m.content}
          renderCitation={citationRenderer(messageSources(m), props.onOpenSource)}
        />
      ) : null}
      {m.status === "error" ? (
        <p className="dk-inline-error">
          <Icon name="alert" />
          {`The answer failed: ${m.error ?? "unknown error"}`}
        </p>
      ) : m.status === "cancelled" ? (
        <p className="dk-muted dk-small">Stopped.</p>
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
          {...(props.jobState ? { jobState: props.jobState } : {})}
        />
      ))}
      {cited.length > 0 || m.sent ? (
        <div className="dk-answer-foot">
          {cited.length > 0 ? (
            <ul className="dk-sources" aria-label="Sources">
              {cited.map((c) => (
                <li key={`${c.kind}:${c.id}`}>
                  <button
                    type="button"
                    className="dk-source"
                    title={c.title ?? c.id}
                    onClick={() => props.onOpenSource(c)}
                  >
                    <span className="dk-source-num">
                      {c.ref ? c.ref.slice(1) : <Icon name={sourceIcon(c.kind)} />}
                    </span>
                    <span className="dk-source-title">{c.title ?? c.id}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {m.sent ? (
            <details className="dk-sent">
              <summary>
                <Icon name="info" />
                What was sent
              </summary>
              <div className="dk-sent-body">
                <p>{sentSummary(m.sent)}</p>
                {m.sent.sources.length > 0 ? (
                  <ul>
                    {m.sent.sources.map((src) => (
                      <li key={`${src.kind}:${src.id}`}>
                        {`${src.ref ? `${src.ref} ` : ""}${src.kind}: ${src.title ?? src.id}`}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function kindLabel(kind: string, labels: ChatLabels): string {
  if (kind === "note") return "Note";
  if (kind === "work-item") return labels.workItem;
  if (kind === "job") return labels.job;
  if (kind === "reply") return "Reply draft";
  return ITEM_KINDS[kind] ?? kind;
}

/** What connectors bring in, as Ask names it. */
const ITEM_KINDS: Record<string, string> = {
  message: "Message",
  email: "Email",
  event: "Event",
  document: "Document",
  item: "Item",
};

function kindIcon(kind: string): IconName {
  if (kind === "work-item") return "task";
  if (kind === "job") return "bolt";
  if (kind === "reply") return "reply";
  if (kind === "message" || kind === "email") return "chat";
  if (kind === "event") return "clock";
  return "file";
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
  jobState?: (jobId: string) => string | null;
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
  const kind = kindLabel(p.kind, labels);
  const title = p.kind === "reply" ? (p.target?.title ?? p.title) : p.title;
  const name = `${kind}: ${title}`;
  const open = p.status === "open";
  const jobNow = p.kind === "job" && p.result ? (props.jobState?.(p.result.ref) ?? null) : null;
  return (
    <section className="dk-proposal" aria-label={`Suggestion: ${name}`} data-kind={p.kind}>
      <p className="dk-proposal-kind">
        <Icon name={kindIcon(p.kind)} />
        {kind}
      </p>
      <h3 className="dk-proposal-title">{title}</h3>
      {p.kind === "work-item" && (p.due || p.priority) ? (
        <p className="dk-proposal-meta">
          {[p.due ? `Due ${p.due}` : "", p.priority ? `Priority ${p.priority}` : ""]
            .filter(Boolean)
            .join(", ")}
        </p>
      ) : null}
      {editing && open ? (
        <form
          className="dk-proposal-form"
          aria-label={`Edit ${name}`}
          onSubmit={(e) => {
            e.preventDefault();
            props.onAccept(proposalEdits(p, draft));
            setEditing(false);
          }}
        >
          {p.kind !== "reply" ? (
            <div className="dk-field">
              <label className="dk-label" htmlFor={`${field}-title`}>
                Title
              </label>
              <input
                id={`${field}-title`}
                className="dk-input"
                maxLength={200}
                value={draft.title}
                onChange={set("title")}
              />
            </div>
          ) : null}
          <div className="dk-field">
            <label className="dk-label" htmlFor={`${field}-body`}>
              {p.kind === "job" ? "Instructions" : "Text"}
            </label>
            <textarea
              id={`${field}-body`}
              className="dk-input"
              rows={p.kind === "job" ? 9 : 5}
              maxLength={20_000}
              value={draft.body}
              onChange={set("body")}
            />
          </div>
          {p.kind === "work-item" ? (
            <div className="dk-proposal-row">
              <div className="dk-field">
                <label className="dk-label" htmlFor={`${field}-due`}>
                  Due
                </label>
                <input
                  id={`${field}-due`}
                  className="dk-input"
                  type="date"
                  value={draft.due}
                  onChange={set("due")}
                />
              </div>
              <div className="dk-field">
                <label className="dk-label" htmlFor={`${field}-priority`}>
                  Priority
                </label>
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
              </div>
            </div>
          ) : null}
          <div className="dk-proposal-actions">
            <button type="submit" className="dk-btn dk-btn-primary" disabled={props.busy}>
              {acceptLabel(p.kind, labels)}
            </button>
            <button type="button" className="dk-btn" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <Markdown className="dk-proposal-body" text={p.body} />
          {p.kind === "job" && open ? (
            <p className="dk-proposal-note">
              Runs in a sandbox copy. Nothing lands in your project until you approve it.
            </p>
          ) : null}
        </>
      )}
      {open && !editing ? (
        <div className="dk-proposal-actions">
          <button
            type="button"
            className="dk-btn dk-btn-primary"
            disabled={props.busy}
            onClick={() => props.onAccept()}
          >
            {p.kind === "job" ? <Icon name="play" /> : null}
            {acceptLabel(p.kind, labels)}
          </button>
          <button type="button" className="dk-btn" onClick={() => setEditing(true)}>
            Edit
          </button>
          <button
            type="button"
            className="dk-btn dk-btn-ghost"
            disabled={props.busy}
            onClick={props.onDismiss}
          >
            Dismiss
          </button>
        </div>
      ) : p.status === "accepted" ? (
        <p className="dk-proposal-done" data-testid="proposal-status">
          {jobNow !== null ? (
            <JobState state={jobNow} />
          ) : (
            <>
              <Icon name="checkCircle" />
              <span>{doneText(p, labels)}</span>
            </>
          )}
          {p.result ? (
            <button
              type="button"
              className="dk-link"
              onClick={() => props.onOpenResult(p.result as { ref: string; view: string })}
            >
              {p.kind === "job" ? `Open ${labels.job.toLowerCase()}` : "Open"}
              <Icon name="forward" />
            </button>
          ) : null}
        </p>
      ) : p.status === "dismissed" ? (
        <p className="dk-proposal-done dk-muted" data-testid="proposal-status">
          Dismissed.
        </p>
      ) : null}
    </section>
  );
}

/**
 * The Ask panel over any view (F13 AC6). Not modal: the view underneath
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
          className="dk-input dk-input-sm"
          value={s.openId ?? ""}
          onChange={(e) => props.chat.select(e.target.value === "" ? null : e.target.value)}
        >
          <option value="">New chat</option>
          {s.conversations.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-icon"
          title="Open on Home"
          aria-label="Open on Home"
          onClick={props.onOpenView}
        >
          <Icon name="expand" />
        </button>
        <button
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-icon"
          title="Close (Esc)"
          aria-label="Close"
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <ChatThread {...props} idPrefix="chat-panel" />
    </aside>
  );
}

/** The body without a first heading that repeats the title shown above it. */
export function bodyWithoutTitle(body: string, title: string): string {
  const m = /^\s*#{1,6}[ \t]+(.*?)[ \t#]*(?:\r?\n|$)/.exec(body);
  if (!m || (m[1] ?? "").trim().toLowerCase() !== title.trim().toLowerCase()) return body;
  return body.slice(m[0].length).replace(/^\s*\n/, "");
}

/** Only https addresses open from DeskOS; the daemon checks the same. */
export function safeLink(link: string | undefined): string | null {
  if (link === undefined) return null;
  try {
    return new URL(link).protocol === "https:" ? link : null;
  } catch {
    return null;
  }
}

/**
 * Something a connector brought in, opened from a citation (M4-T09). Read
 * only, shown as plain text exactly as Ask was sent it: none of it is markup.
 */
export function ItemSourceView(props: { item: SyncedItemView; onBack: () => void }): ReactNode {
  const { item } = props;
  const link = safeLink(item.link);
  return (
    <section className="dk-page dk-page-narrow" aria-label="Source">
      <div className="dk-back-row">
        <button
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-sm dk-back"
          onClick={props.onBack}
        >
          <Icon name="back" />
          Back
        </button>
      </div>
      <article>
        <h1 className="dk-note-title">{item.title}</h1>
        <p className="dk-note-path">
          {`${ITEM_KINDS[item.kind] ?? item.kind} from ${item.connector} (${item.provider})`}
        </p>
        {link ? (
          <p className="dk-item-link">
            <a className="dk-btn dk-btn-sm" href={link} target="_blank" rel="noopener noreferrer">
              <Icon name="globe" />
              Open where it came from
            </a>
          </p>
        ) : null}
        <pre className="dk-item-text">{item.text}</pre>
      </article>
    </section>
  );
}

/** A note or work item opened from a citation or an accepted proposal. Read only. */
export function NoteSourceView(props: {
  note: NoteView | null;
  error: string | null;
  onBack: () => void;
}): ReactNode {
  const n = props.note;
  const fields = n ? Object.entries(n.fields).filter(([k]) => k !== "title") : [];
  return (
    <section className="dk-page dk-page-narrow" aria-label="Source">
      <div className="dk-back-row">
        <button
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-sm dk-back"
          onClick={props.onBack}
        >
          <Icon name="back" />
          Back
        </button>
      </div>
      {props.error ? (
        <p className="dk-callout" data-tone="danger" role="alert">
          <Icon name="alert" />
          <span>{props.error}</span>
        </p>
      ) : n === null ? (
        <p className="dk-loading">Loading…</p>
      ) : (
        <article>
          <h1 className="dk-note-title">{n.title}</h1>
          <p className="dk-note-path">{n.path}</p>
          {fields.length > 0 ? (
            <dl className="dk-facts dk-note-fields">
              {fields.map(([k, v]) => (
                <Fragment key={k}>
                  <dt>{k}</dt>
                  <dd>{typeof v === "string" ? v : JSON.stringify(v)}</dd>
                </Fragment>
              ))}
            </dl>
          ) : null}
          <Markdown className="dk-note-body" text={bodyWithoutTitle(n.body, n.title)} />
          {n.truncated ? (
            <p className="dk-muted dk-small">Cut short: the note is very long.</p>
          ) : null}
        </article>
      )}
    </section>
  );
}
