import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  type ConnectorProblemView,
  type ConnectorView,
  type DaemonClient,
  DaemonError,
} from "../api/client.ts";
import type { EventStream } from "../api/event-stream.ts";
import { count, formatRelative, formatTime, formatUntil } from "./format.ts";
import { Icon } from "./icons.tsx";
import type { Tone } from "./job-state.ts";
import { EmptyState, PageHeader, StatusDot } from "./ui.tsx";

/**
 * Connectors: where the workspace's data comes from and how each source is
 * (M4-T07). Messages can quote a source, so they are shown as plain text.
 */

/** The scheduler's name for a sync. */
const SYNC_KIND = "connector.sync";

export interface ConnectorsState {
  /** Null: not known yet. */
  connectors: ConnectorView[] | null;
  /** Entries in the config that could not be used. */
  problems: ConnectorProblemView[];
  /** The connector a sync is being asked for. */
  busy: string | null;
  error: string | null;
}

const EMPTY: ConnectorsState = { connectors: null, problems: [], busy: null, error: null };

export function connectorErrorText(err: unknown): string {
  if (!(err instanceof DaemonError)) return "Request failed.";
  switch (err.code) {
    case "network":
      return "The daemon did not answer. Is it running?";
    case "paused":
      return "Automation is paused, so nothing is synced. Resume it first.";
    case "not_read":
      return "Reading is turned off for this connector in config.json.";
    case "unknown_connector":
      return "This connector is not set up any more. Reload the page.";
    default:
      return `Request failed (${err.code}).`;
  }
}

/** What went wrong last. A failed sync counts before a failed check: a good check may be older. */
function problemOf(c: ConnectorView): { kind: string; message: string } | null {
  if (!c.config.enabled) return null;
  if (c.sync.every_minutes !== null && c.sync.error) return c.sync.error;
  const { status, message } = c.health;
  if (status === "ok" || status === "unknown") return null;
  return { kind: status, message: message ?? "" };
}

/** Whether it waits for the owner to connect it, or to do so again. */
export function needsConnecting(c: ConnectorView): boolean {
  return problemOf(c)?.kind === "unauthorized";
}

/** Where a connector stands, in a word or two. */
export function standing(c: ConnectorView): { tone: Tone; label: string } {
  const { sync } = c;
  if (!c.config.enabled) return { tone: "neutral", label: "Off" };
  if (sync.running) return { tone: "active", label: "Syncing" };
  const problem = problemOf(c);
  if (problem?.kind === "unauthorized") return { tone: "attention", label: "Not connected" };
  if (problem?.kind === "rate_limited") return { tone: "info", label: "Waiting" };
  if (problem?.kind === "degraded") return { tone: "attention", label: "Partly working" };
  if (problem) return { tone: "danger", label: "Not working" };
  if (sync.every_minutes === null) return { tone: "neutral", label: "Not read" };
  if (sync.last_ok_at === null) return { tone: "neutral", label: "Not synced yet" };
  return sync.more ? { tone: "info", label: "More to read" } : { tone: "ok", label: "Up to date" };
}

export interface ConnectorsController {
  state: ConnectorsState;
  refresh: () => void;
  sync: (id: string) => Promise<void>;
}

/** Lives in the shell: the sidebar counts what is not connected. */
export function useConnectors(opts: {
  client: DaemonClient;
  stream: EventStream | null;
  workspaceId: string | null;
  /** Gets a rejected token. */
  onUnauthorized: (err: unknown) => void;
  initial?: Partial<ConnectorsState>;
}): ConnectorsController {
  const { client, stream, workspaceId, onUnauthorized } = opts;
  const [state, setState] = useState<ConnectorsState>(() => ({ ...EMPTY, ...opts.initial }));
  const shown = useRef(workspaceId);
  // The latest request. An older answer that comes in later is dropped.
  const latest = useRef(0);

  const patch = useCallback((p: Partial<ConnectorsState>) => setState((s) => ({ ...s, ...p })), []);

  const explain = useCallback(
    (err: unknown): string => {
      if (err instanceof DaemonError && err.status === 401) onUnauthorized(err);
      return connectorErrorText(err);
    },
    [onUnauthorized],
  );

  const refresh = useCallback(() => {
    const ws = shown.current;
    if (ws === null) return;
    latest.current += 1;
    const mine = latest.current;
    client.connectors(ws).then(
      (r) => {
        if (latest.current === mine) patch({ ...r, error: null });
      },
      (err: unknown) => {
        if (latest.current === mine) patch({ error: explain(err) });
      },
    );
  }, [client, patch, explain]);

  useEffect(() => {
    shown.current = workspaceId;
    latest.current += 1;
    setState({ ...EMPTY });
    refresh();
    if (workspaceId === null || !stream) return;
    return stream.subscribe(workspaceId, ["scheduler.run.*"], (event) => {
      if ((event.payload as { kind?: unknown } | undefined)?.kind === SYNC_KIND) refresh();
    });
  }, [workspaceId, stream, refresh]);

  const sync = useCallback(
    async (id: string) => {
      const ws = shown.current;
      if (ws === null) return;
      patch({ busy: id, error: null });
      let error: string | null = null;
      try {
        await client.syncConnector(ws, id);
      } catch (err) {
        error = explain(err);
      }
      if (shown.current !== ws) return;
      setState((s) => ({ ...s, busy: s.busy === id ? null : s.busy, error }));
      // The events of the run bring the rest. Without them, this shows at least that it began.
      if (error === null) refresh();
    },
    [client, patch, explain, refresh],
  );

  return { state, refresh, sync };
}

export function ConnectorsView(props: {
  state: ConnectorsState;
  workspaceId: string;
  /** The kill switch is on: nothing is synced. */
  paused: boolean;
  onSync: (id: string) => void;
}): ReactNode {
  const { connectors, problems, busy, error } = props.state;
  return (
    <section className="dk-page dk-page-narrow" aria-labelledby="connectors-title">
      <PageHeader
        id="connectors-title"
        title="Connectors"
        subtitle="Where this workspace's data comes from. What comes in is kept on this computer. Ask does not read it yet."
      />
      <div className="dk-connectors">
        {problems.map((p) => (
          <p key={p.id} className="dk-callout" data-tone="warn" role="note">
            <Icon name="alert" />
            <span>{`"${p.id}" in config.json cannot be used: ${p.problem}`}</span>
          </p>
        ))}
        {error ? (
          <p className="dk-callout" data-tone="danger" role="alert">
            <Icon name="alert" />
            <span>{error}</span>
          </p>
        ) : null}
        {connectors === null ? (
          error ? null : (
            <p className="dk-loading">Loading…</p>
          )
        ) : connectors.length > 0 ? (
          <ul className="dk-connector-list" aria-labelledby="connectors-title">
            {connectors.map((c) => (
              <ConnectorRow
                key={c.id}
                connector={c}
                workspaceId={props.workspaceId}
                paused={props.paused}
                isBusy={busy === c.id}
                onSync={props.onSync}
              />
            ))}
          </ul>
        ) : problems.length > 0 ? null : (
          <EmptyState icon="plug" title="No connectors yet">
            <p>
              Add one to this workspace in config.json, then restart DeskOS. The steps for each
              service are in docs/RUNBOOK.md.
            </p>
          </EmptyState>
        )}
      </div>
    </section>
  );
}

function ConnectorRow(props: {
  connector: ConnectorView;
  workspaceId: string;
  paused: boolean;
  isBusy: boolean;
  onSync: (id: string) => void;
}): ReactNode {
  const { connector: c, paused } = props;
  const { sync } = c;
  const { tone, label } = standing(c);
  const problem = problemOf(c);
  const isRead = c.config.enabled && sync.every_minutes !== null;
  // Asking again before then would not be passed on.
  const mustWait =
    sync.error?.kind === "rate_limited" && Date.parse(sync.error.retry_at) > Date.now();
  return (
    <li className="dk-connector" data-connector-id={c.id}>
      <div className="dk-connector-text">
        <div className="dk-connector-head">
          <h2 className="dk-connector-title">{c.label}</h2>
          <code>{c.id}</code>
          <StatusDot tone={tone} label={label} />
        </div>
        {problem?.message ? <p className="dk-connector-problem">{problem.message}</p> : null}
        {needsConnecting(c) && c.auth !== "none" ? (
          <>
            <p className="dk-connector-problem">To connect it, run this in the DeskOS folder:</p>
            <pre className="dk-pre">
              {`pnpm --filter @deskos/daemon connect -- ${props.workspaceId} ${c.id}`}
            </pre>
          </>
        ) : null}
        <p
          className="dk-connector-facts"
          title={sync.last_ok_at ? `Last synced ${formatTime(sync.last_ok_at)}` : undefined}
        >
          {factsOf(c, paused)}
        </p>
      </div>
      {isRead ? (
        <button
          type="button"
          className="dk-btn dk-btn-sm"
          aria-label={`Sync now: ${c.label} (${c.id})`}
          disabled={paused || props.isBusy || sync.running || mustWait}
          onClick={() => props.onSync(c.id)}
        >
          Sync now
        </button>
      ) : null}
    </li>
  );
}

/** The small print, in sentences. */
export function factsOf(c: ConnectorView, paused: boolean, now: number = Date.now()): string {
  const { sync } = c;
  const facts: string[] = [];
  if (!c.config.enabled) facts.push("Turned off in config.json.");
  if (sync.last_ok_at) facts.push(`Last synced ${formatRelative(sync.last_ok_at, now)}.`);
  if (sync.last_ok_at || sync.items > 0) facts.push(`${count(sync.items, "item")} kept.`);
  if (c.config.enabled) {
    if (sync.every_minutes === null) facts.push("Not read by itself.");
    else if (paused) facts.push("Paused.");
    else if (!sync.running && sync.next_at) {
      facts.push(`Next sync ${formatUntil(sync.next_at, now)}.`);
    }
    if (c.effective.includes("act")) facts.push("Can send, each time only after you approve it.");
  }
  return facts.join(" ");
}
