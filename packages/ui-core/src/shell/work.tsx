import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  type BriefFactView,
  type BriefSummaryView,
  type BriefView,
  type ChatStatusView,
  type DaemonClient,
  DaemonError,
  type ModeEntryView,
  type ModeView,
  type SummaryRunView,
  type Vocabulary,
  type WorkItemView,
} from "../api/client.ts";
import type { EventStream } from "../api/event-stream.ts";
import { formatDay, formatRelative, formatTime } from "./format.ts";
import { Icon } from "./icons.tsx";
import type { Tone } from "./job-state.ts";
import { modeName } from "./modes.tsx";
import { EmptyState, PageHeader, Spinner, StatusDot } from "./ui.tsx";

/**
 * Work items, and "where I left off" for one (F3): the last thing done, what
 * is in the way, the next step, and where it stands. Facts were gathered from
 * outside, and a summary was written by a model from them: both are shown as
 * plain text, never as markdown.
 */

const CHANGED = "work_item.changed";
/** Changes come in bursts, for example when DeskOS starts: they are read once. */
const SETTLE_MS = 200;

export interface WorkLabels {
  singular: string;
  plural: string;
}

export function workLabels(vocabulary: Vocabulary | null | undefined): WorkLabels {
  return vocabulary?.work_item ?? { singular: "Work item", plural: "Work items" };
}

const STATUS: Record<string, { label: string; tone: Tone }> = {
  open: { label: "Open", tone: "neutral" },
  in_progress: { label: "In progress", tone: "active" },
  blocked: { label: "Blocked", tone: "danger" },
  done: { label: "Done", tone: "ok" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

const statusOf = (status: string): { label: string; tone: Tone } =>
  Object.hasOwn(STATUS, status)
    ? (STATUS[status] as { label: string; tone: Tone })
    : { label: status, tone: "neutral" };

export const isFinished = (item: Pick<WorkItemView, "status">): boolean =>
  item.status === "done" || item.status === "cancelled";

/**
 * The mode "restore" opens for a work item: the one chosen for it, or the
 * workspace's only one. Null: the owner has to choose, or the chosen one is gone.
 */
export function matchingMode(
  item: Pick<WorkItemView, "mode">,
  modes: readonly ModeEntryView[] | null,
): ModeView | null {
  if (item.mode !== undefined) return modes?.find((m) => m.mode.id === item.mode)?.mode ?? null;
  return modes?.length === 1 ? (modes[0]?.mode ?? null) : null;
}

export function workErrorText(err: unknown): string {
  if (!(err instanceof DaemonError)) return "Request failed.";
  if (err.code === "network") return "The daemon did not answer. Is it running?";
  if (err.code === "unknown_work_item") return "This is no longer in the workspace.";
  if (err.code === "unknown_mode") return "There is no such mode any more.";
  if (err.code === "ai_disabled") return AI_OFF;
  return `Request failed (${err.code}).`;
}

const AI_OFF = "AI is off for this workspace.";

/** Why the last summary asked for is not there. */
export function summaryProblemText(problem: NonNullable<SummaryRunView["problem"]>): string {
  switch (problem.reason) {
    case "no_facts":
      return "There are no facts to summarize yet.";
    case "nothing_traceable":
      return "The answer was thrown away: no sentence of it could be traced to the facts.";
    case "outdated":
      return "The facts changed while the summary was written, so it was dropped. Ask again.";
    default:
      return `The summary failed: ${problem.message ?? "unknown error"}`;
  }
}

export interface WorkState {
  /** In the daemon's order. Null: not known yet. */
  items: WorkItemView[] | null;
  /** How many there are. The list can be cut short. */
  total: number;
  /** Why the list could not be loaded. */
  error: string | null;
  /** The one whose brief is open. */
  openId: string | null;
  /** Null: not known yet, or gone. */
  brief: BriefView | null;
  briefError: string | null;
  /** The choice of a mode for the open one, while it is being saved. */
  savingMode: { mode: string | null } | null;
  /** How the open one's summary goes. Null: not known yet. */
  summaryRun: SummaryRunView | null;
  /** A click on Summarize or Stop is on its way. */
  summaryAsked: boolean;
  /** Why that click did nothing. */
  summaryError: string | null;
}

const EMPTY: WorkState = {
  items: null,
  total: 0,
  error: null,
  openId: null,
  brief: null,
  briefError: null,
  savingMode: null,
  summaryRun: null,
  summaryAsked: false,
  summaryError: null,
};

export interface WorkController {
  state: WorkState;
  /** Reads the list, and the open brief, again. */
  refresh: () => void;
  /** Opens one brief, or with null goes back to the list. */
  open: (id: string | null) => void;
  /** Chooses the mode that belongs to the open one, or with null takes the choice back. */
  chooseMode: (mode: string | null) => void;
  /** Has a summary of the open one written. Sends its facts to the model. */
  summarize: () => void;
  stopSummary: () => void;
}

/** Lives in the shell: the palette lists the items, and a look at a source leads back here. */
export function useWork(opts: {
  client: DaemonClient;
  stream: EventStream | null;
  workspaceId: string | null;
  /** Gets a rejected token. */
  onUnauthorized: (err: unknown) => void;
  initial?: Partial<WorkState>;
}): WorkController {
  const { client, stream, workspaceId, onUnauthorized } = opts;
  const [state, setState] = useState<WorkState>(() => ({ ...EMPTY, ...opts.initial }));
  // What is on screen now, and the latest request for each part of it. An
  // answer that is not the latest, or for another workspace, is dropped.
  const shown = useRef({ ws: workspaceId, id: opts.initial?.openId ?? null });
  const latestList = useRef(0);
  const latestBrief = useRef(0);

  const patch = useCallback((p: Partial<WorkState>) => setState((s) => ({ ...s, ...p })), []);

  const explain = useCallback(
    (err: unknown): string => {
      if (err instanceof DaemonError && err.status === 401) onUnauthorized(err);
      return workErrorText(err);
    },
    [onUnauthorized],
  );

  const loadList = useCallback(() => {
    const { ws } = shown.current;
    latestList.current += 1;
    const mine = latestList.current;
    if (ws === null) return;
    client.workItems(ws).then(
      (r) => {
        if (latestList.current === mine) patch({ ...r, error: null });
      },
      (err: unknown) => {
        if (latestList.current === mine) patch({ error: explain(err) });
      },
    );
  }, [client, patch, explain]);

  /** Resolves when the answer is in, whatever it was. */
  const loadBrief = useCallback(async (): Promise<void> => {
    const { ws, id } = shown.current;
    latestBrief.current += 1;
    const mine = latestBrief.current;
    if (ws === null || id === null) return;
    await client.workItemBrief(ws, id).then(
      (r) => {
        if (latestBrief.current === mine) patch({ ...r, briefError: null });
      },
      (err: unknown) => {
        if (latestBrief.current !== mine) return;
        const isGone = err instanceof DaemonError && err.code === "unknown_work_item";
        // After any other failure what was known stays on screen.
        patch({ briefError: explain(err), ...(isGone ? { brief: null } : {}) });
      },
    );
  }, [client, patch, explain]);

  const refresh = useCallback(() => {
    loadList();
    void loadBrief();
  }, [loadList, loadBrief]);

  useEffect(() => {
    shown.current = { ws: workspaceId, id: null };
    setState({ ...EMPTY });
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

  const open = useCallback(
    (id: string | null) => {
      shown.current = { ...shown.current, id };
      const { items: _, total: __, error: ___, ...closed } = EMPTY;
      patch({ ...closed, openId: id });
      void loadBrief();
    },
    [patch, loadBrief],
  );

  const chooseMode = useCallback(
    (mode: string | null) => {
      const at = shown.current;
      if (at.ws === null || at.id === null) return;
      patch({ savingMode: { mode } });
      client.setWorkItemMode(at.ws, at.id, mode).then(
        () => {
          if (shown.current !== at) return;
          setState((s) => {
            if (!s.brief) return { ...s, savingMode: null };
            const { mode: _, ...item } = s.brief.work_item;
            const work_item = mode === null ? item : { ...item, mode };
            return { ...s, savingMode: null, briefError: null, brief: { ...s.brief, work_item } };
          });
          refresh();
        },
        (err: unknown) => {
          if (shown.current === at) patch({ savingMode: null, briefError: explain(err) });
        },
      );
    },
    [client, patch, explain, refresh],
  );

  const askSummary = useCallback(
    (ask: (ws: string, id: string) => Promise<void>) => {
      const at = shown.current;
      if (at.ws === null || at.id === null) return;
      patch({ summaryAsked: true, summaryError: null });
      ask(at.ws, at.id)
        .catch((err: unknown) => {
          // One is being made already, asked for in another window: show that one.
          if (err instanceof DaemonError && err.code === "summary_busy") return;
          if (shown.current === at) patch({ summaryError: explain(err) });
        })
        // Read before the button works again, so that it says what is so.
        .then(() => (shown.current === at ? loadBrief() : undefined))
        .then(() => {
          if (shown.current === at) patch({ summaryAsked: false });
        });
    },
    [patch, explain, loadBrief],
  );
  const summarize = useCallback(
    () => askSummary((ws, id) => client.startSummary(ws, id)),
    [askSummary, client],
  );
  const stopSummary = useCallback(
    () => askSummary((ws, id) => client.stopSummary(ws, id)),
    [askSummary, client],
  );

  return { state, refresh, open, chooseMode, summarize, stopSummary };
}

export function WorkView(props: {
  state: WorkState;
  labels: WorkLabels;
  onOpen: (id: string) => void;
}): ReactNode {
  const { items, total, error } = props.state;
  const { singular, plural } = props.labels;
  return (
    <section className="dk-page" aria-labelledby="work-title">
      <PageHeader id="work-title" title={plural} subtitle="Open one to see where you left off." />
      <div className="dk-work">
        {error ? <Failure text={error} /> : null}
        {items === null ? (
          error ? null : (
            <p className="dk-loading">Loading…</p>
          )
        ) : items.length === 0 ? (
          <EmptyState icon="task" title={`No ${plural.toLowerCase()} yet`}>
            {`On Home, describe something you have to do and ask for a ${singular.toLowerCase()}. The assistant drafts it for you to accept.`}
          </EmptyState>
        ) : (
          <>
            <div className="dk-table-card">
              <table className="dk-table" aria-label={plural}>
                <thead>
                  <tr>
                    <th scope="col" className="dk-col-title">
                      Title
                    </th>
                    <th scope="col">Status</th>
                    <th scope="col">Priority</th>
                    <th scope="col" className="dk-num">
                      Due
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr
                      key={item.id}
                      data-work-item={item.id}
                      // The title button is the keyboard path; a row click only widens the mouse target.
                      onClick={() => props.onOpen(item.id)}
                    >
                      <td>
                        <button
                          type="button"
                          className="dk-cell-title"
                          onClick={(e) => {
                            e.stopPropagation();
                            props.onOpen(item.id);
                          }}
                        >
                          {item.title}
                        </button>
                      </td>
                      <td>
                        <StatusDot {...statusOf(item.status)} />
                      </td>
                      <td>{item.priority ? priorityLabel(item.priority) : null}</td>
                      <td className="dk-num">
                        {item.due ? (
                          <time className="dk-quiet" dateTime={item.due}>
                            {formatDay(item.due)}
                          </time>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {total > items.length ? (
              <p className="dk-muted dk-small" role="note">
                {`Showing ${items.length} of ${total}. Unfinished ones come first.`}
              </p>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

const priorityLabel = (p: string): string => p.charAt(0).toUpperCase() + p.slice(1);

export function Failure(props: { text: string }): ReactNode {
  return (
    <p className="dk-callout" data-tone="danger" role="alert">
      <Icon name="alert" />
      <span>{props.text}</span>
    </p>
  );
}

export type BriefSource = NonNullable<BriefFactView["source"]>;

/** What "restore" needs to know and can do (F3). */
export interface RestoreControls {
  /** Null: not known yet. */
  modes: readonly ModeEntryView[] | null;
  /** A choice being saved. */
  saving: { mode: string | null } | null;
  /** A mode is being opened. */
  isOpening: boolean;
  onChoose: (mode: string | null) => void;
  onRestore: (mode: string) => void;
}

/** What the summary needs to know and can do (F3). */
export interface SummaryControls {
  /** Whether AI is on here, and where it sends. Null: not known yet. */
  ai: Pick<ChatStatusView, "enabled" | "reason" | "to"> | null;
  /** Null: not known yet. */
  run: SummaryRunView | null;
  /** A click is on its way. */
  isAsked: boolean;
  /** Why the last click did nothing. */
  error: string | null;
  onStart: () => void;
  onStop: () => void;
}

export function BriefPage(props: {
  brief: BriefView | null;
  error: string | null;
  labels: WorkLabels;
  restore: RestoreControls;
  summary: SummaryControls;
  onBack: () => void;
  onOpenSource: (source: BriefSource) => void;
}): ReactNode {
  const { brief, error, onOpenSource } = props;
  return (
    <section className="dk-page dk-page-narrow" aria-label="Where you left off">
      <div className="dk-back-row">
        <button
          type="button"
          className="dk-btn dk-btn-ghost dk-btn-sm dk-back"
          onClick={props.onBack}
        >
          <Icon name="back" />
          {props.labels.plural}
        </button>
      </div>
      <div className="dk-work">
        {error ? <Failure text={error} /> : null}
        {brief ? (
          <BriefBody
            brief={brief}
            labels={props.labels}
            restore={props.restore}
            summary={props.summary}
            onOpenSource={onOpenSource}
          />
        ) : error ? null : (
          <p className="dk-loading">Loading…</p>
        )}
      </div>
    </section>
  );
}

function BriefBody(props: {
  brief: BriefView;
  labels: WorkLabels;
  restore: RestoreControls;
  summary: SummaryControls;
  onOpenSource: (source: BriefSource) => void;
}): ReactNode {
  const { brief, onOpenSource } = props;
  const { work_item: item, captured_at, last, blocking, next, state } = brief;
  const word = props.labels.singular.toLowerCase();
  const isGathered = captured_at !== null;
  const isOpen = !isFinished(item);
  const isMarkedOnly = item.status === "blocked" && blocking.length === 0;
  return (
    <>
      <PageHeader
        title={item.title}
        subtitle={
          <span className="dk-brief-meta">
            <StatusDot {...statusOf(item.status)} />
            {item.priority ? <span>{`${priorityLabel(item.priority)} priority`}</span> : null}
            {item.due ? <time dateTime={item.due}>{`Due ${formatDay(item.due)}`}</time> : null}
            {isGathered ? (
              <time dateTime={captured_at} title={formatTime(captured_at)}>
                {`Facts last changed ${formatRelative(captured_at)}`}
              </time>
            ) : null}
          </span>
        }
        actions={
          <button
            type="button"
            className="dk-btn dk-btn-sm"
            onClick={() => onOpenSource({ kind: "work-item", id: item.id })}
          >
            <Icon name="file" />
            Open note
          </button>
        }
      />
      {isOpen ? <Restore item={item} {...props.restore} /> : null}
      {isGathered ? (
        <Summary summary={brief.summary} {...props.summary} onOpenSource={onOpenSource} />
      ) : null}
      {isGathered ? (
        <Part title="Last thing done">
          {last ? (
            <Facts facts={[last]} onOpenSource={onOpenSource} />
          ) : (
            <None>Nothing recorded.</None>
          )}
        </Part>
      ) : (
        <p className="dk-callout" role="note">
          <Icon name="info" />
          <span>{`Nothing was gathered for this ${word} yet. It shows up here by itself.`}</span>
        </p>
      )}
      {isOpen && (isGathered || isMarkedOnly) ? (
        <Part title="In the way">
          {isMarkedOnly ? (
            <None>{`This ${word} is marked blocked. No fact says by what.`}</None>
          ) : blocking.length === 0 ? (
            <None>Nothing known.</None>
          ) : (
            <Facts facts={blocking} onOpenSource={onOpenSource} />
          )}
        </Part>
      ) : null}
      {isOpen && isGathered ? (
        <Part title="Next step">
          {next ? (
            <div className="dk-brief-next">
              <p className="dk-brief-next-text">{next.text}</p>
              <p className="dk-muted dk-small">
                {`Because of ${next.because.label}: ${firstLine(next.because.value)}`}
              </p>
            </div>
          ) : (
            <None>No fact calls for anything.</None>
          )}
        </Part>
      ) : null}
      {isGathered ? (
        <Part title="Where it stands">
          {state.length === 0 ? (
            <None>Nothing else known.</None>
          ) : (
            <Facts facts={state} onOpenSource={onOpenSource} />
          )}
        </Part>
      ) : null}
    </>
  );
}

/** The mode of a work item, and the button that opens it. Left out where there is no mode at all. */
function Restore(props: RestoreControls & { item: WorkItemView }): ReactNode {
  const { item, modes, saving } = props;
  if (modes === null || (modes.length === 0 && item.mode === undefined)) return null;
  const chosen = saving ? (saving.mode ?? undefined) : item.mode;
  const match = matchingMode(chosen === undefined ? {} : { mode: chosen }, modes);
  const isGone = chosen !== undefined && match === null;
  const only = modes.length === 1 ? modes[0] : undefined;
  return (
    <div className="dk-brief-restore">
      <label className="dk-label" htmlFor="brief-mode">
        Mode
      </label>
      <select
        id="brief-mode"
        className="dk-input dk-input-sm"
        value={chosen ?? ""}
        disabled={saving !== null}
        onChange={(e) => props.onChoose(e.target.value === "" ? null : e.target.value)}
      >
        <option value="">{only ? `The only one: ${modeName(only.mode)}` : "None chosen"}</option>
        {isGone ? <option value={chosen}>{`${chosen} (gone)`}</option> : null}
        {modes.map(({ mode }) => (
          <option key={mode.id} value={mode.id}>
            {modeName(mode)}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="dk-btn dk-btn-sm dk-btn-primary"
        disabled={match === null || saving !== null || props.isOpening}
        onClick={() => match && props.onRestore(match.id)}
      >
        <Icon name="layout" />
        Restore
      </button>
    </div>
  );
}

/** Written by a model when the owner asks for it. The facts it comes from are always below. */
function Summary(
  props: SummaryControls & {
    summary: BriefSummaryView | null;
    onOpenSource: (source: BriefSource) => void;
  },
): ReactNode {
  const { summary, ai, run, isAsked, error } = props;
  const isRunning = run?.running ?? false;
  const problem = run?.problem ?? null;
  return (
    <Part title="Summary">
      {summary ? (
        <div className="dk-brief-summary">
          <ul className="dk-brief-claims">
            {summary.claims.map((claim, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: sentences have no id, and two can be the same.
              <li key={i}>
                <p className="dk-brief-claim">{claim.text}</p>
                <Because facts={claim.because} onOpenSource={props.onOpenSource} />
              </li>
            ))}
          </ul>
          <p className="dk-muted dk-small">
            {`Written by AI (${summary.model}), `}
            <time dateTime={summary.generated_at} title={formatTime(summary.generated_at)}>
              {formatRelative(summary.generated_at)}
            </time>
            {". It can be wrong: the facts are below."}
          </p>
        </div>
      ) : null}
      {error ? <Failure text={error} /> : null}
      {problem && !isRunning ? (
        <p className="dk-callout" data-tone="warn" role="status">
          <Icon name="alert" />
          <span>{summaryProblemText(problem)}</span>
        </p>
      ) : null}
      <div className="dk-brief-ask">
        {isRunning ? (
          <>
            <button
              type="button"
              className="dk-btn dk-btn-sm"
              disabled={isAsked}
              onClick={props.onStop}
            >
              Stop
            </button>
            <span className="dk-brief-writing" role="status">
              <Spinner />
              Writing a summary…
            </span>
          </>
        ) : (
          <>
            <button
              type="button"
              className="dk-btn dk-btn-sm"
              disabled={isAsked || run === null || !ai?.enabled}
              aria-describedby="brief-summary-hint"
              onClick={props.onStart}
            >
              {summary ? "Summarize again" : "Summarize"}
            </button>
            <span className="dk-muted dk-small" id="brief-summary-hint">
              {ai === null
                ? null
                : ai.enabled
                  ? `Sends the facts below to ${ai.to}.`
                  : (ai.reason ?? AI_OFF)}
            </span>
          </>
        )}
      </div>
    </Part>
  );
}

/** The facts one sentence follows from. They open like the facts below. */
function Because(props: {
  facts: readonly BriefFactView[];
  onOpenSource: (source: BriefSource) => void;
}): ReactNode {
  return (
    <ul className="dk-brief-because" aria-label="Because of">
      {props.facts.map(({ label, value, source }, i) => {
        const said = `${label}: ${firstLine(value)}`;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: facts have no id, and two can be the same.
          <li key={i}>
            {source ? (
              <button
                type="button"
                className="dk-link"
                aria-label={`Open ${said}`}
                onClick={() => props.onOpenSource(source)}
              >
                {said}
              </button>
            ) : (
              said
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Part(props: { title: string; children: ReactNode }): ReactNode {
  return (
    <section className="dk-brief-part" aria-label={props.title}>
      <h2 className="dk-section-title">{props.title}</h2>
      {props.children}
    </section>
  );
}

function None(props: { children: ReactNode }): ReactNode {
  return <p className="dk-muted dk-small">{props.children}</p>;
}

/** Enough of a value to tell facts apart: its first line, cut when it is long. */
export function firstLine(value: string): string {
  const line = value.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > 100 ? `${line.slice(0, 97)}...` : line;
}

function Facts(props: {
  facts: readonly BriefFactView[];
  onOpenSource: (source: BriefSource) => void;
}): ReactNode {
  return (
    <ul className="dk-brief-facts">
      {props.facts.map((f, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: facts have no id, and two can be the same.
        <Fact key={i} fact={f} onOpenSource={props.onOpenSource} />
      ))}
    </ul>
  );
}

function Fact(props: {
  fact: BriefFactView;
  onOpenSource: (source: BriefSource) => void;
}): ReactNode {
  const { label, value, source, observed_at, occurs_at } = props.fact;
  return (
    <li className="dk-brief-fact">
      <div className="dk-brief-fact-head">
        <span className="dk-brief-label">{label}</span>
        {occurs_at ? (
          <time dateTime={occurs_at}>{formatDay(occurs_at, true)}</time>
        ) : observed_at ? (
          <time dateTime={observed_at} title={formatTime(observed_at)}>
            {formatRelative(observed_at)}
          </time>
        ) : null}
        {source ? (
          <button
            type="button"
            className="dk-link"
            aria-label={`Open ${label}: ${firstLine(value)}`}
            onClick={() => props.onOpenSource(source)}
          >
            Open
          </button>
        ) : null}
      </div>
      {/[\r\n]/.test(value.trim()) ? (
        <pre className="dk-pre">{value}</pre>
      ) : (
        <p className="dk-brief-value">{value}</p>
      )}
    </li>
  );
}
