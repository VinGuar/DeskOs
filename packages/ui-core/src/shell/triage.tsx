import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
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
import { EmptyState, PageHeader } from "./ui.tsx";
import { Failure, workErrorText } from "./work.tsx";

/**
 * What waits on the owner (F4), the most pressing first, each with the reasons
 * for where it stands. The daemon ranks; nothing here does. Titles, names, and
 * asks were written by others: they are shown as plain text, never as markdown.
 */

const CHANGED = "triage.changed";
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

export interface TriageState {
  /** The most pressing first. Null: not known yet. */
  items: TriageItemView[] | null;
  /** How many there are. The list can be cut short. */
  total: number;
  /** Why the list could not be loaded. */
  error: string | null;
}

const EMPTY: TriageState = { items: null, total: 0, error: null };

export interface TriageController {
  state: TriageState;
  refresh: () => void;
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

  const refresh = useCallback(() => {
    latest.current += 1;
    const mine = latest.current;
    if (workspaceId === null) return;
    client.triage(workspaceId).then(
      (r) => {
        if (latest.current === mine) setState({ ...r, error: null });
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
    const unsubscribe = stream.subscribe(workspaceId, [CHANGED], soon);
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

  return { state, refresh };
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

export function TriageView(props: {
  state: TriageState;
  /** Opens one synced item, by the id a source has. */
  onOpen: (id: string) => void;
}): ReactNode {
  const { items, total, error } = props.state;
  const known = new Set(GROUPS.map((g) => g.id));
  const groups = [
    ...GROUPS.map((g) => ({ ...g, items: (items ?? []).filter((i) => i.priority === g.id) })),
    {
      id: "other",
      title: "Other",
      about: "",
      items: (items ?? []).filter((i) => !known.has(i.priority)),
    },
  ].filter((g) => g.items.length > 0);
  return (
    <section className="dk-page dk-page-narrow" aria-labelledby="triage-title">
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
          groups.map((g) => <Group key={g.id} {...g} onOpen={props.onOpen} />)
        )}
        {items !== null && total > items.length ? (
          <p className="dk-muted dk-small" role="note">
            {`Showing ${items.length} of ${total}, the most pressing ones.`}
          </p>
        ) : null}
      </div>
    </section>
  );
}

function Group(props: {
  id: string;
  title: string;
  about: string;
  items: readonly TriageItemView[];
  onOpen: (id: string) => void;
}): ReactNode {
  const { id, title, about, items } = props;
  return (
    <section className="dk-brief-part" aria-label={title} data-priority={id}>
      <div className="dk-section-head">
        <h2 className="dk-section-title">{title}</h2>
        <span className="dk-count">{items.length}</span>
        <span className="dk-muted dk-small">{about}</span>
      </div>
      <ul className="dk-brief-facts">
        {items.map((item) => (
          <Item key={item.thread} item={item} onOpen={props.onOpen} />
        ))}
      </ul>
    </section>
  );
}

function Item(props: { item: TriageItemView; onOpen: (id: string) => void }): ReactNode {
  const { item, onOpen } = props;
  const all = matters(item);
  const asking = all.find((i) => i.ask !== undefined);
  const dated = all.find((i) => i.deadline !== undefined);
  return (
    <li className="dk-triage-item">
      <h3 className="dk-triage-title">
        <button type="button" className="dk-cell-title" onClick={() => onOpen(item.id)}>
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
      </p>
      {asking ? (
        <p className="dk-triage-ask">
          {asking !== item && asking.sender ? `${asking.sender.name}: ${asking.ask}` : asking.ask}
        </p>
      ) : null}
      <Reasons item={item} />
      <Sources evidence={item.evidence} places={all.length} onOpen={onOpen} />
    </li>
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
