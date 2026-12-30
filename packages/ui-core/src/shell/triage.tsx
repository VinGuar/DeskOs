import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import {
  type AiRunView,
  type ChatStatusView,
  type DaemonClient,
  DaemonError,
  type TriageEvidenceView,
  type TriageItemView,
  type TriageMatterView,
  type TriageReasonView,
} from "../api/client.ts";
import type { EventStream } from "../api/event-stream.ts";
import { safeLink } from "./chat.tsx";
import { count, formatDay, formatRelative, formatTime } from "./format.ts";
import { Icon } from "./icons.tsx";
import { EmptyState, PageHeader, Spinner } from "./ui.tsx";
import { AI_OFF, Failure, workErrorText } from "./work.tsx";

/**
 * What waits on the owner (F4), the most pressing first, each with the reasons
 * for where it stands. The daemon ranks; nothing here does. Titles, names, and
 * asks were written by others: they are shown as plain text, never as markdown.
 */

/** A reply decided on in Approvals no longer waits there. */
const TOPICS = ["triage.changed", "approval.*"];
/** Changes come in bursts while a source is read: they are read once. */
const SETTLE_MS = 200;
const DAY_MS = 86_400_000;
/** Sources shown without a click, when they all are of one conversation. */
const FEW_SOURCES = 3;

/** In the daemon's order. */
const GROUPS: readonly { id: string; title: string; about: string }[] = [
  {
    id: "blocking_someone",
    title: "Blocking someone",
    about: "Somebody cannot go on without you.",
  },
  { id: "needs_reply", title: "Needs a reply", about: "Asked of you in particular." },
  { id: "can_wait", title: "Can wait", about: "Not pressing, or not clearly for you." },
  { id: "fyi", title: "For your information", about: "Asks nothing." },
  { id: "noise", title: "Noise", about: "Mailings and the like." },
];
const groupTitle = (id: string): string => GROUPS.find((g) => g.id === id)?.title ?? id;

/** How many the sidebar counts: those somebody waits for. */
export const pressing = (items: readonly TriageItemView[] | null): number =>
  (items ?? []).filter((i) => i.priority === "blocking_someone" || i.priority === "needs_reply")
    .length;

/** A reply the owner is writing. */
export interface ReplyDraft {
  text: string;
  /** Id of the item it was begun for: a newer message in the thread gives it another. */
  item: string;
}

export interface TriageState {
  /** The most pressing first. Null: not known yet. */
  items: TriageItemView[] | null;
  /** How many there are. The list can be cut short. */
  total: number;
  /** Why the list could not be loaded. */
  error: string | null;
  /** Thread of the selected item: it stays the same while a conversation goes on. */
  selected: string | null;
  /** Where the selected item was when it went. Moving goes on from there. */
  place: number;
  /** How the last marking went, or why no suggestion was begun. */
  notice: { text: string; failed: boolean } | null;
  /** Replies begun and not handed in, by thread. */
  drafts: Readonly<Record<string, ReplyDraft>>;
  /** Thread of the reply being handed in. */
  replying: string | null;
}

const EMPTY: TriageState = {
  items: null,
  total: 0,
  error: null,
  selected: null,
  place: 0,
  notice: null,
  drafts: {},
  replying: null,
};

export interface TriageActions {
  select: (thread: string) => void;
  /** Puts an item where the owner says. Null: back to where the rules have it. */
  mark: (item: TriageItemView, priority: string | null) => void;
  /** Has a model say what an item asks, and write a reply to start from. */
  suggest: (item: TriageItemView) => void;
  stopSuggesting: (item: TriageItemView) => void;
  /** Begins a reply, in place of the one begun before. */
  beginReply: (item: TriageItemView, text: string) => void;
  writeReply: (thread: string, text: string) => void;
  dropReply: (thread: string) => void;
  /** Puts the reply in Approvals. Sends nothing. */
  submitReply: (item: TriageItemView) => void;
}

export interface TriageController extends TriageActions {
  state: TriageState;
  refresh: () => void;
}

/** A group for each priority there is something of, in the order they are shown. */
function groupsOf(items: readonly TriageItemView[]) {
  const known = new Set(GROUPS.map((g) => g.id));
  return [
    ...GROUPS.map((g) => ({ ...g, items: items.filter((i) => i.priority === g.id) })),
    { id: "other", title: "Other", about: "", items: items.filter((i) => !known.has(i.priority)) },
  ].filter((g) => g.items.length > 0);
}

/** The items from the top of the page to its end. */
const shownOrder = (items: readonly TriageItemView[] | null): TriageItemView[] =>
  groupsOf(items ?? []).flatMap((g) => g.items);

/** The list as it is now. What was selected stays so while it waits, wherever it went. */
export function withList(
  state: TriageState,
  list: { items: TriageItemView[]; total: number },
): TriageState {
  const { selected } = state;
  const next = { ...state, ...list, error: null };
  if (selected === null || list.items.some((i) => i.thread === selected)) return next;
  // Nothing takes its place by itself: a key pressed just then would hit the wrong one.
  const was = shownOrder(state.items).findIndex((i) => i.thread === selected);
  return { ...next, selected: null, place: Math.max(0, was) };
}

/** The item one down (1) or up (-1) from the selected one, or from where it was. */
export function stepFrom(state: TriageState, by: 1 | -1): TriageItemView | undefined {
  const order = shownOrder(state.items);
  const at = order.findIndex((i) => i.thread === state.selected);
  const to = at >= 0 ? at + by : by === 1 ? state.place : state.place - 1;
  return order[Math.min(Math.max(to, 0), order.length - 1)];
}

/** Whether marking it so would change anything. */
export const canMark = (item: TriageItemView, priority: string | null): boolean =>
  priority === null ? item.by_rules !== undefined : priority !== item.priority;

/** The reply begun in a thread. Threads are named by their source: any name can come. */
export const draftOf = (state: Pick<TriageState, "drafts">, thread: string) =>
  Object.hasOwn(state.drafts, thread) ? state.drafts[thread] : undefined;

export function withDraft(state: TriageState, thread: string, draft: ReplyDraft | null) {
  const others = Object.entries(state.drafts).filter(([t]) => t !== thread);
  return {
    ...state,
    drafts: Object.fromEntries(draft === null ? others : [...others, [thread, draft]]),
  };
}

/** Whether a reply can be begun: its connector drafts, and none waits for a decision. */
export const canBeginReply = (item: TriageItemView): boolean =>
  item.can_reply === true && !item.reply_request;

/** What is still to be filled in, such as "[your answer]". Links and check boxes are none. */
export const gapsIn = (text: string): { at: number; text: string }[] =>
  [...text.matchAll(/\[[^[\]\n]{2,}\](?!\()/g)].map((m) => ({ at: m.index, text: m[0] }));

type KeyAction =
  | { move: 1 | -1 }
  | { mark: string | null }
  | { open: true }
  | { suggest: true }
  | { reply: true };

/** What a key does in the list. */
export function keyAction(key: string): KeyAction | null {
  switch (key) {
    case "j":
    case "J":
    case "ArrowDown":
      return { move: 1 };
    case "k":
    case "K":
    case "ArrowUp":
      return { move: -1 };
    case "Enter":
      return { open: true };
    case "0":
      return { mark: null };
    case "s":
    case "S":
      return { suggest: true };
    case "r":
    case "R":
      return { reply: true };
  }
  const group = /^[1-9]$/.test(key) ? GROUPS[Number(key) - 1] : undefined;
  return group ? { mark: group.id } : null;
}

/** `not`: what did not happen, such as "Not moved". */
function failureText(not: string, err: unknown): string {
  if (err instanceof DaemonError) {
    if (err.code === "unknown_triage_item") return `${not}: this no longer waits on you.`;
    if (err.code === "triage_item_changed") {
      return `${not}: something new came in. Look at it again.`;
    }
  }
  return `${not}. ${workErrorText(err)}`;
}

/** Why a reply is not in Approvals. */
export function replyFailureText(err: unknown): string {
  const not = "Not put in Approvals";
  if (err instanceof DaemonError) {
    if (err.code === "reply_waiting") return `${not}: another reply to this waits there already.`;
    if (err.code === "reply_not_possible") {
      return `${not}: ${err.detail ?? "this cannot be answered from DeskOS"}`;
    }
    // Nothing else can be wrong with what is sent.
    if (err.code === "bad_request") return `${not}: the reply is too long.`;
  }
  return failureText(not, err);
}

/** Why the last suggestion asked for is not there. */
export function suggestionProblemText(problem: NonNullable<AiRunView["problem"]>): string {
  switch (problem.reason) {
    case "no_sources":
      return "There was no text to send, so nothing was sent.";
    case "nothing_asked":
      return "The AI found nothing that is asked of you here.";
    case "nothing_traceable":
      return "The answer was thrown away: it could not be traced to the messages.";
    case "outdated":
      return "The messages changed while the suggestion was written, so it was dropped. Ask again.";
    default:
      return `The suggestion failed: ${problem.message ?? "unknown error"}`;
  }
}

/** Lives in the shell: the sidebar counts what presses, whatever view is open. */
export function useTriage(opts: {
  client: DaemonClient;
  stream: EventStream | null;
  workspaceId: string | null;
  /** Gets a rejected token. */
  onUnauthorized: (err: unknown) => void;
  initial?: Partial<TriageState>;
}): TriageController {
  const { client, stream, workspaceId, onUnauthorized } = opts;
  const [state, setState] = useState<TriageState>(() => ({ ...EMPTY, ...opts.initial }));
  // An answer that is not to the latest request, or for another workspace, is dropped.
  const latest = useRef(0);
  // Which visit to a workspace this is, so that an answer for an earlier one is dropped.
  const visit = useRef(0);
  const marking = useRef(false);
  const asking = useRef(false);
  const replying = useRef(false);

  const refresh = useCallback(() => {
    latest.current += 1;
    const mine = latest.current;
    if (workspaceId === null) return;
    client.triage(workspaceId).then(
      (r) => {
        if (latest.current === mine) setState((s) => withList(s, r));
      },
      (err: unknown) => {
        if (latest.current !== mine) return;
        if (err instanceof DaemonError && err.status === 401) onUnauthorized(err);
        // What was known stays on screen.
        setState((s) => ({ ...s, error: workErrorText(err) }));
      },
    );
  }, [client, workspaceId, onUnauthorized]);

  useEffect(() => {
    visit.current += 1;
    marking.current = false;
    asking.current = false;
    replying.current = false;
    setState(EMPTY);
    refresh();
    if (workspaceId === null || !stream) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
      timer ??= setTimeout(() => {
        timer = null;
        refresh();
      }, SETTLE_MS);
    };
    const unsubscribe = stream.subscribe(workspaceId, TOPICS, soon);
    // Nothing tells what changed while the connection was down.
    const unwatch = stream.watchStatus((status) => {
      if (status === "open") soon();
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
      unwatch();
    };
  }, [workspaceId, stream, refresh]);

  const select = useCallback((thread: string) => {
    setState((s) => (s.selected === thread ? s : { ...s, selected: thread, notice: null }));
  }, []);

  const mark = useCallback(
    (item: TriageItemView, priority: string | null) => {
      if (workspaceId === null || marking.current || !canMark(item, priority)) return;
      const mine = visit.current;
      marking.current = true;
      const done = (text: string, failed: boolean) => {
        if (visit.current !== mine) return;
        marking.current = false;
        setState((s) => ({ ...s, notice: { text, failed } }));
        refresh();
      };
      client.setTriagePriority(workspaceId, item, priority).then(
        () => {
          const to = priority ?? item.by_rules ?? "";
          done(`${priority === null ? "Back" : "Moved"} to "${groupTitle(to)}".`, false);
        },
        (err: unknown) => {
          if (err instanceof DaemonError && err.status === 401) onUnauthorized(err);
          done(failureText("Not moved", err), true);
        },
      );
    },
    [client, workspaceId, onUnauthorized, refresh],
  );

  /** Starts or stops one. What comes of it is in the list. */
  const ask = useCallback(
    (not: string, call: (ws: string) => Promise<void>) => {
      if (workspaceId === null || asking.current) return;
      const mine = visit.current;
      asking.current = true;
      const done = (notice: TriageState["notice"]) => {
        if (visit.current !== mine) return;
        asking.current = false;
        setState((s) => ({ ...s, notice }));
        refresh();
      };
      call(workspaceId).then(
        () => done(null),
        (err: unknown) => {
          if (err instanceof DaemonError) {
            if (err.status === 401) onUnauthorized(err);
            // One is being made already: the list shows it.
            if (err.code === "suggestion_busy") return done(null);
          }
          done({ text: failureText(not, err), failed: true });
        },
      );
    },
    [workspaceId, onUnauthorized, refresh],
  );
  const suggest = useCallback(
    (item: TriageItemView) => ask("No suggestion", (ws) => client.startTriageSuggestion(ws, item)),
    [ask, client],
  );
  const stopSuggesting = useCallback(
    (item: TriageItemView) => ask("Not stopped", (ws) => client.stopTriageSuggestion(ws, item)),
    [ask, client],
  );

  const beginReply = useCallback((item: TriageItemView, text: string) => {
    setState((s) => ({ ...withDraft(s, item.thread, { text, item: item.id }), notice: null }));
  }, []);
  const writeReply = useCallback((thread: string, text: string) => {
    setState((s) => {
      const draft = draftOf(s, thread);
      return draft ? withDraft(s, thread, { ...draft, text }) : s;
    });
  }, []);
  const dropReply = useCallback((thread: string) => {
    setState((s) => withDraft(s, thread, null));
  }, []);
  const submitReply = useCallback(
    (item: TriageItemView) => {
      const text = draftOf(state, item.thread)?.text ?? "";
      if (workspaceId === null || replying.current || text.trim() === "") return;
      const mine = visit.current;
      replying.current = true;
      setState((s) => ({ ...s, replying: item.thread, notice: null }));
      const done = (sent: boolean, words: string) => {
        if (visit.current !== mine) return;
        replying.current = false;
        setState((s) => ({
          ...(sent ? withDraft(s, item.thread, null) : s),
          replying: null,
          notice: { text: words, failed: !sent },
        }));
        refresh();
      };
      client.replyToTriage(workspaceId, item, text).then(
        () => done(true, "Your reply is in Approvals. It is sent once you approve it there."),
        (err: unknown) => {
          if (err instanceof DaemonError && err.status === 401) onUnauthorized(err);
          done(false, replyFailureText(err));
        },
      );
    },
    [client, workspaceId, state, onUnauthorized, refresh],
  );

  return {
    state,
    refresh,
    select,
    mark,
    suggest,
    stopSuggesting,
    beginReply,
    writeReply,
    dropReply,
    submitReply,
  };
}

/** What a signal says, as a sentence about the item. */
const SIGNALS: Record<string, string> = {
  review_asked: "Your review was asked for",
  changes_asked: "Changes were asked of you",
  unresolved: "An open comment waits for you",
  question: "Asks a question",
  names_me: "Names you",
  direct: "Sent to you directly",
  invitation: "An invitation you have not answered",
  assigned: "Assigned to you",
  one_recipient: "You are the only recipient",
  on_my_work: "About your own work",
  handed_over: "You added it by hand",
  bulk: "A mailing",
};

const RULES: Record<string, string> = {
  overdue: "Overdue",
  due_today: "Due within a day",
  due_soon: "Due within three days",
  due_later: "Has a date",
  old: "Nothing new for a month",
  elsewhere: "Came up in other places too",
  nothing_asked: "Asks nothing",
};

const wordsFor = (words: Record<string, string>, code: string): string | undefined =>
  Object.hasOwn(words, code) ? words[code] : undefined;

/** One reason in words. `about` is the item it speaks of, `rules` where the rules have it. */
export function reasonText(
  reason: TriageReasonView,
  about: Pick<TriageMatterView, "at">,
  { rules, now = Date.now() }: { rules?: string | undefined; now?: number } = {},
): string {
  const { code, points, signal, text } = reason;
  const way = points < 0 ? "lower" : "higher";
  switch (code) {
    case "marked":
      return rules === undefined
        ? "You put it here"
        : `You put it here, the rules say "${groupTitle(rules)}"`;
    case "marked_sender":
      return `You put others from this sender ${way}`;
    case "marked_signal": {
      const like = signal === undefined ? undefined : wordsFor(SIGNALS, signal);
      return `You put others like it ${way}${like ? ` ("${like}")` : ""}`;
    }
    case "waiting": {
      const days = about.at === undefined ? 0 : Math.floor((now - Date.parse(about.at)) / DAY_MS);
      return days > 0 ? `Waiting for ${count(days, "day")}` : "Waiting";
    }
    case "found":
      if (text !== undefined) return text;
  }
  // A code this version does not know yet still says something.
  return wordsFor(SIGNALS, code) ?? wordsFor(RULES, code) ?? code.replaceAll("_", " ");
}

/**
 * The item and what is joined under it, the one that decided where it stands
 * first: its ask and its date are what the reasons speak of.
 */
function matters(item: TriageItemView): TriageMatterView[] {
  const also = item.also ?? [];
  const cause = also.find((i) => item.reasons.some((r) => r.item === i.id));
  return cause ? [cause, item, ...also.filter((i) => i !== cause)] : [item, ...also];
}

/** Where keys are typed, or mean something else. */
const TAKES_KEYS =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="dialog"]';

/** Whether AI is on here, and where it sends. Null: not known yet. */
type Ai = Pick<ChatStatusView, "enabled" | "reason" | "to"> | null;

/** What an item needs to be opened, selected, marked, asked about, and answered. */
interface ItemActions
  extends Pick<TriageActions, "select" | "mark" | "suggest" | "stopSuggesting"> {
  ai: Ai;
  /** Begins a reply and goes to its field. */
  onReply: (item: TriageItemView, text?: string) => void;
  /** The reply begun in a thread, and what its editor does. */
  editorOf: (item: TriageItemView) => ReplyEditorProps | null;
  onOpenApprovals: () => void;
  /** Opens one synced item, by the id a source has. */
  onOpen: (id: string) => void;
}

export function TriageView(props: {
  state: TriageState;
  actions: TriageActions;
  ai: Ai;
  /** False while something else takes the keys. */
  keys: boolean;
  onOpen: (id: string) => void;
  onOpenApprovals: () => void;
}): ReactNode {
  const { state, ai, keys, onOpen, onOpenApprovals } = props;
  const { select, mark, suggest, stopSuggesting } = props.actions;
  const { beginReply, writeReply, dropReply, submitReply } = props.actions;
  const { items, total, error, notice } = state;
  const groups = groupsOf(items ?? []);
  const page = useRef<HTMLElement | null>(null);
  const selected = items?.find((i) => i.thread === state.selected);
  /** Whether the reply's field is to be gone to once it is there. */
  const toField = useRef(false);

  const onReply = useCallback(
    (item: TriageItemView, text?: string) => {
      const field = fieldOf(page.current);
      // One begun already goes on, unless there is a text to take its place.
      if (field && text === undefined) return field.focus();
      toField.current = true;
      beginReply(item, text ?? "");
    },
    [beginReply],
  );
  const editorOf = (item: TriageItemView): ReplyEditorProps | null => {
    const { thread } = item;
    const draft = draftOf(state, thread);
    return draft
      ? {
          item,
          draft,
          busy: state.replying !== null,
          onWrite: (text) => writeReply(thread, text),
          onDrop: () => dropReply(thread),
          onSubmit: () => submitReply(item),
          onLeave: () => titleOf(page.current, thread)?.focus(),
        }
      : null;
  };
  const actions: ItemActions = {
    select,
    mark,
    suggest,
    stopSuggesting,
    ai,
    onReply,
    editorOf,
    onOpen,
    onOpenApprovals,
  };

  useEffect(() => {
    if (!keys) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target instanceof Element && e.target.closest(TAKES_KEYS)) return;
      const action = keyAction(e.key);
      if (action === null) return;
      if ("move" in action) {
        const to = stepFrom(state, action.move);
        if (!to) return;
        e.preventDefault();
        select(to.thread);
        titleOf(page.current, to.thread)?.focus();
      } else if (selected && !e.repeat) {
        if ("mark" in action) mark(selected, action.mark);
        else if ("suggest" in action) {
          // With AI off, the item says so next to its button.
          if (ai?.enabled && !selected.suggestion_run?.running) suggest(selected);
        } else if ("reply" in action) {
          if (!canBeginReply(selected) && !draftOf(state, selected.thread)) return;
          // Or the letter would be typed into the field.
          e.preventDefault();
          onReply(selected);
        }
        // On a button or a link, Enter is that one's own.
        else if (e.target === document.body) onOpen(selected.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keys, state, selected, ai, select, mark, suggest, onReply, onOpen]);

  // Coming back to the list, and when the selected item moves to another group.
  const thread = selected?.thread;
  const priority = selected?.priority;
  useEffect(() => {
    if (thread === undefined || priority === undefined) return;
    const title = titleOf(page.current, thread);
    title?.closest("li")?.scrollIntoView({ block: "nearest" });
    // Only focus that was lost is taken: it may be in the chat panel.
    if (document.activeElement === document.body) title?.focus({ preventScroll: true });
  }, [thread, priority]);

  const { drafts } = state;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the field comes and goes with the drafts
  useEffect(() => {
    if (toField.current) {
      toField.current = false;
      const field = fieldOf(page.current);
      if (field) selectGap(field, gapsIn(field.value)[0]);
    } else if (thread !== undefined && document.activeElement === document.body) {
      // The field went, and focus with it.
      titleOf(page.current, thread)?.focus({ preventScroll: true });
    }
  }, [drafts]);

  return (
    <section className="dk-page dk-page-narrow" aria-labelledby="triage-title" ref={page}>
      <PageHeader
        id="triage-title"
        title="Triage"
        subtitle="What waits on you, the most pressing first."
      />
      <div className="dk-work">
        {error ? <Failure text={error} /> : null}
        {items === null ? (
          error ? null : (
            <p className="dk-loading">Loading…</p>
          )
        ) : items.length === 0 ? (
          <EmptyState icon="list" title="Nothing waits on you">
            Messages, invitations, and requests from this workspace's connectors show up here.
          </EmptyState>
        ) : (
          groups.map((g) => <Group key={g.id} {...g} selected={state.selected} actions={actions} />)
        )}
        {items !== null && total > items.length ? (
          <p className="dk-muted dk-small" role="note">
            {`Showing ${items.length} of ${total}, the most pressing ones.`}
          </p>
        ) : null}
      </div>
      {items !== null && items.length > 0 ? (
        <div className="dk-triage-bar">
          <p role="status" data-failed={notice?.failed ? "true" : undefined}>
            {notice?.text}
          </p>
          <KeyHelp />
        </div>
      ) : null}
    </section>
  );
}

const titleOf = (page: HTMLElement | null, thread: string): HTMLElement | null =>
  page?.querySelector<HTMLElement>(`[data-thread="${CSS.escape(thread)}"]`) ?? null;

/** The field of the reply on the selected item. */
const fieldOf = (page: HTMLElement | null): HTMLTextAreaElement | null =>
  page?.querySelector<HTMLTextAreaElement>("textarea[data-reply]") ?? null;

/** Goes to a gap, so that typing fills it. Without one: to the end. */
function selectGap(field: HTMLTextAreaElement, gap: { at: number; text: string } | undefined) {
  const at = gap?.at ?? field.value.length;
  field.focus();
  field.setSelectionRange(at, at + (gap?.text.length ?? 0));
}

function KeyHelp(): ReactNode {
  const keys: [string[], string][] = [
    [["J", "K"], "or a click selects"],
    [["Enter"], "opens"],
    [["1", "to", String(GROUPS.length)], "moves"],
    [["0"], "back to the rules"],
    [["S"], "suggests"],
    [["R"], "replies"],
  ];
  return (
    <p className="dk-triage-keys">
      {keys.map(([names, does]) => (
        <span key={does}>
          {names.map((n) =>
            n === "to" ? (
              " to "
            ) : (
              <kbd className="dk-kbd" key={n}>
                {n}
              </kbd>
            ),
          )}
          {` ${does}`}
        </span>
      ))}
    </p>
  );
}

function Group(props: {
  id: string;
  title: string;
  about: string;
  items: readonly TriageItemView[];
  selected: string | null;
  actions: ItemActions;
}): ReactNode {
  const { id, title, about, items, selected, actions } = props;
  return (
    <section className="dk-brief-part" aria-label={title} data-priority={id}>
      <div className="dk-section-head">
        <h2 className="dk-section-title">{title}</h2>
        <span className="dk-count">{items.length}</span>
        <span className="dk-muted dk-small">{about}</span>
      </div>
      <ul className="dk-brief-facts">
        {items.map((item) => (
          <Item
            key={item.thread}
            item={item}
            selected={item.thread === selected}
            actions={actions}
          />
        ))}
      </ul>
    </section>
  );
}

function Item(props: { item: TriageItemView; selected: boolean; actions: ItemActions }): ReactNode {
  const { item, selected, actions } = props;
  const { select, onOpen } = actions;
  const all = matters(item);
  const asking = all.find((i) => i.ask !== undefined);
  const dated = all.find((i) => i.deadline !== undefined);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: J, K, and Tab do the same from the keyboard
    <li
      className="dk-triage-item"
      aria-current={selected ? "true" : undefined}
      onClick={() => select(item.thread)}
      onFocus={(e) => {
        // Not on a mouse press: the list would move under the pointer before the click.
        if (e.target.matches(":focus-visible")) select(item.thread);
      }}
    >
      <h3 className="dk-triage-title">
        <button
          type="button"
          className="dk-cell-title"
          data-thread={item.thread}
          onClick={() => onOpen(item.id)}
        >
          {item.title}
        </button>
      </h3>
      <p className="dk-triage-meta">
        {item.sender ? <span>{item.sender.name}</span> : null}
        {item.at ? (
          <time dateTime={item.at} title={formatTime(item.at)}>
            {formatRelative(item.at)}
          </time>
        ) : null}
        {dated?.deadline ? (
          <span className="dk-triage-due">
            <time dateTime={dated.deadline}>{`Due ${formatDay(dated.deadline, true)}`}</time>
            {dated.due ? ` ("${dated.due}")` : null}
          </span>
        ) : null}
        {selected ? null : item.reply_request ? (
          <span>Reply waits in Approvals</span>
        ) : actions.editorOf(item) ? (
          <span>Reply begun</span>
        ) : null}
      </p>
      {asking ? (
        <p className="dk-triage-ask">
          {asking !== item && asking.sender ? `${asking.sender.name}: ${asking.ask}` : asking.ask}
        </p>
      ) : null}
      <Reasons item={item} />
      <Sources evidence={item.evidence} places={all.length} onOpen={onOpen} />
      {selected ? (
        <>
          <Suggestion item={item} actions={actions} />
          <Reply item={item} actions={actions} />
          <Priorities item={item} onMark={actions.mark} />
        </>
      ) : null}
    </li>
  );
}

/** Written by a model when the owner asks for it. Moves nothing and sends nothing. */
function Suggestion(props: { item: TriageItemView; actions: ItemActions }): ReactNode {
  const { item, actions } = props;
  const { ai } = actions;
  const { suggestion: made, suggestion_run: run } = item;
  const editor = actions.editorOf(item);
  // Nothing typed is lost without being told so.
  const written = editor !== null && editor.draft.text.trim() !== "";
  const hint = useId();
  return (
    <section className="dk-triage-suggestion" aria-label="AI suggestion">
      {made ? (
        <div className="dk-brief-summary">
          <div>
            <p className="dk-brief-claim">{made.ask.text}</p>
            <ul className="dk-brief-because" aria-label="Because of">
              {item.evidence
                .filter((e) => made.ask.sources.includes(e.id))
                .map((e) => (
                  <li key={e.id}>
                    <button
                      type="button"
                      className="dk-link"
                      aria-label={`Open ${e.title} from ${e.provider}`}
                      onClick={() => actions.onOpen(e.id)}
                    >
                      {e.title}
                    </button>
                  </li>
                ))}
            </ul>
          </div>
          {made.reply !== null ? (
            <div>
              <p className="dk-muted dk-small">A reply to start from. It is not sent.</p>
              <blockquote className="dk-triage-reply" aria-label="Suggested reply">
                {made.reply}
              </blockquote>
              {canBeginReply(item) ? (
                <button
                  type="button"
                  className="dk-btn dk-btn-sm dk-triage-use"
                  disabled={editor?.busy || editor?.draft.text === made.reply}
                  onClick={() => actions.onReply(item, made.reply ?? "")}
                >
                  {written ? "Replace your reply with this" : "Start from this"}
                </button>
              ) : null}
            </div>
          ) : made.reply_dropped ? (
            <p className="dk-muted dk-small">
              The reply was thrown away: it had something in it that the messages do not say.
            </p>
          ) : null}
          <p className="dk-muted dk-small">
            {`Written by AI (${made.model}), `}
            <time dateTime={made.generated_at} title={formatTime(made.generated_at)}>
              {formatRelative(made.generated_at)}
            </time>
            {". It can be wrong: check the messages."}
          </p>
        </div>
      ) : null}
      {run?.problem && !run.running ? (
        <p className="dk-callout" data-tone="warn" role="status">
          <Icon name="alert" />
          <span>{suggestionProblemText(run.problem)}</span>
        </p>
      ) : null}
      <div className="dk-brief-ask">
        {run?.running ? (
          <>
            <button
              type="button"
              className="dk-btn dk-btn-sm"
              onClick={() => actions.stopSuggesting(item)}
            >
              Stop
            </button>
            <span className="dk-brief-writing" role="status">
              <Spinner />
              Writing a suggestion…
            </span>
          </>
        ) : (
          <>
            <button
              type="button"
              className="dk-btn dk-btn-sm"
              disabled={!ai?.enabled}
              aria-label={made ? "Suggest again" : "Suggest"}
              aria-keyshortcuts="S"
              aria-describedby={hint}
              onClick={() => actions.suggest(item)}
            >
              <kbd className="dk-kbd">S</kbd>
              {made ? "Suggest again" : "Suggest"}
            </button>
            <span className="dk-muted dk-small" id={hint}>
              {ai === null
                ? null
                : ai.enabled
                  ? `Says what is asked of you${item.can_reply ? ", with a reply to start from" : ""}. Sends these messages to ${ai.to}.`
                  : (ai.reason ?? AI_OFF)}
            </span>
          </>
        )}
      </div>
    </section>
  );
}

/** Written by the owner, with or without AI. It goes to Approvals and nowhere else. */
function Reply(props: { item: TriageItemView; actions: ItemActions }): ReactNode {
  const { item, actions } = props;
  const editor = actions.editorOf(item);
  if (!editor && !item.reply_request && !item.can_reply) return null;
  return (
    <section className="dk-triage-suggestion" aria-label="Reply">
      {item.reply_request ? (
        <div className="dk-brief-ask">
          <button type="button" className="dk-btn dk-btn-sm" onClick={actions.onOpenApprovals}>
            Open Approvals
          </button>
          <span className="dk-muted dk-small">
            A reply to this waits there for your OK. It is not sent yet.
          </span>
        </div>
      ) : null}
      {editor ? (
        <ReplyEditor {...editor} />
      ) : item.reply_request ? null : (
        <div className="dk-brief-ask">
          <button
            type="button"
            className="dk-btn dk-btn-sm"
            aria-label="Reply"
            aria-keyshortcuts="R"
            onClick={() => actions.onReply(item)}
          >
            <kbd className="dk-kbd">R</kbd>
            Reply
          </button>
          <span className="dk-muted dk-small">Goes to Approvals first. Works without AI.</span>
        </div>
      )}
    </section>
  );
}

interface ReplyEditorProps {
  item: TriageItemView;
  draft: ReplyDraft;
  /** One is being handed in. */
  busy: boolean;
  onWrite: (text: string) => void;
  onDrop: () => void;
  onSubmit: () => void;
  /** Back to the list, with the draft kept. */
  onLeave: () => void;
}

function ReplyEditor(props: ReplyEditorProps): ReactNode {
  const { item, draft, busy, onWrite, onDrop, onSubmit, onLeave } = props;
  const field = useRef<HTMLTextAreaElement | null>(null);
  const hint = useId();
  const gaps = gapsIn(draft.text);
  const ready = !busy && canBeginReply(item) && draft.text.trim() !== "";
  return (
    <>
      <label className="dk-field">
        <span className="dk-label">Your reply</span>
        <textarea
          ref={field}
          data-reply=""
          className="dk-input"
          rows={5}
          value={draft.text}
          readOnly={busy}
          aria-describedby={hint}
          onChange={(e) => onWrite(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") {
              // The chat panel would close on it too.
              e.preventDefault();
              onLeave();
            } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              if (ready && !e.repeat) onSubmit();
            }
          }}
        />
      </label>
      {gaps.length > 0 ? (
        <p className="dk-triage-gaps">
          Still to fill in:
          {gaps.map((gap) => (
            <button
              key={gap.at}
              type="button"
              className="dk-link"
              onClick={() => field.current && selectGap(field.current, gap)}
            >
              {gap.text}
            </button>
          ))}
        </p>
      ) : null}
      {draft.item !== item.id ? (
        <p className="dk-callout" data-tone="warn" role="status">
          <Icon name="alert" />
          <span>Something new came in after you began this reply. Read it first.</span>
        </p>
      ) : null}
      <div className="dk-brief-ask">
        <button
          type="button"
          className="dk-btn dk-btn-sm dk-btn-primary"
          aria-keyshortcuts="Control+Enter"
          disabled={!ready}
          onClick={onSubmit}
        >
          Put in Approvals
        </button>
        <button
          type="button"
          className="dk-btn dk-btn-sm dk-btn-ghost"
          disabled={busy}
          onClick={onDrop}
        >
          Discard
        </button>
        <span className="dk-muted dk-small" id={hint}>
          {item.reply_request
            ? "Decide on the one in Approvals first."
            : item.can_reply
              ? "Nothing is sent until you approve it in Approvals. Ctrl+Enter puts it there, Escape leaves the field."
              : "This cannot be answered from DeskOS now."}
        </span>
      </div>
    </>
  );
}

/** Where the owner can put the selected item, each with its key. */
function Priorities(props: { item: TriageItemView; onMark: TriageActions["mark"] }): ReactNode {
  const { item, onMark } = props;
  return (
    <fieldset className="dk-triage-move" aria-label="Priority">
      {GROUPS.map((g, i) => (
        <button
          key={g.id}
          type="button"
          className="dk-btn dk-btn-sm"
          aria-label={g.title}
          aria-pressed={g.id === item.priority}
          aria-keyshortcuts={String(i + 1)}
          onClick={() => onMark(item, g.id)}
        >
          <kbd className="dk-kbd">{i + 1}</kbd>
          {g.title}
        </button>
      ))}
      {canMark(item, null) ? (
        <button
          type="button"
          className="dk-btn dk-btn-sm dk-btn-ghost"
          aria-label="Back to the rules"
          aria-keyshortcuts="0"
          onClick={() => onMark(item, null)}
        >
          <kbd className="dk-kbd">0</kbd>
          Back to the rules
        </button>
      ) : null}
    </fieldset>
  );
}

/** The item's own reasons, then those of what is joined under it, each under its title. */
function Reasons(props: { item: TriageItemView }): ReactNode {
  const { item } = props;
  const parts = [item, ...(item.also ?? [])].map((about) => ({
    about,
    reasons: item.reasons.filter((r) => (r.item ?? item.id) === about.id),
  }));
  return parts
    .filter((p) => p.reasons.length > 0)
    .map(({ about, reasons }) => {
      const label = about === item ? "Why it is here" : `Because of "${about.title}"`;
      return (
        <div className="dk-triage-why" key={about.id}>
          <span>{`${label}:`}</span>
          <ul aria-label={label}>
            {reasons.map((r, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: two packs can find the same.
              <li key={i}>{reasonText(r, about, { rules: item.by_rules })}</li>
            ))}
          </ul>
        </div>
      );
    });
}

function Sources(props: {
  evidence: readonly TriageEvidenceView[];
  /** The first ones are of one place each: they are always in sight. */
  places: number;
  onOpen: (id: string) => void;
}): ReactNode {
  const { evidence, onOpen } = props;
  const shown = Math.max(FEW_SOURCES, props.places);
  const rest = evidence.slice(shown);
  const list = (label: string, some: readonly TriageEvidenceView[]) => (
    <ul className="dk-triage-sources" aria-label={label}>
      {some.map((e) => (
        <Source key={e.id} evidence={e} onOpen={onOpen} />
      ))}
    </ul>
  );
  return (
    <>
      {list("Sources", evidence.slice(0, shown))}
      {rest.length > 0 ? (
        <details className="dk-disclosure">
          <summary>
            <Icon name="forward" />
            {count(rest.length, "more source")}
          </summary>
          {list("More sources", rest)}
        </details>
      ) : null}
    </>
  );
}

function Source(props: { evidence: TriageEvidenceView; onOpen: (id: string) => void }): ReactNode {
  const { id, provider, title } = props.evidence;
  const link = safeLink(props.evidence.link);
  return (
    <li>
      <span className="dk-tag">{provider}</span>
      <button
        type="button"
        className="dk-link"
        aria-label={`Open ${title} from ${provider}`}
        onClick={() => props.onOpen(id)}
      >
        {title}
      </button>
      {link ? (
        <a
          className="dk-link"
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open ${title} where it came from`}
          title="Open where it came from"
        >
          <Icon name="globe" />
        </a>
      ) : null}
    </li>
  );
}
