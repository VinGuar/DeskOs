import { Component, type ReactNode, useState } from "react";
import type {
  AuditEntryView,
  PanelView,
  PendingActionView,
  UnsentActionView,
} from "../api/client.ts";
import type { PaletteCommand } from "../palette/palette.ts";
import type { PanelProps, PanelRegistry } from "../panels/registry.ts";
import { formatTime, formatUntil } from "./format.ts";
import { Icon, Logo } from "./icons.tsx";
import { EmptyState, PageHeader, StatusDot } from "./ui.tsx";

export { formatTime } from "./format.ts";

export function NoToken(): ReactNode {
  return (
    <main className="dk-notoken" aria-labelledby="no-token-title">
      <div className="dk-notoken-card">
        <Logo />
        <h1 id="no-token-title">DeskOS</h1>
        <p>This page needs the link the daemon printed when it started.</p>
        <p>
          Open the <code>http://127.0.0.1:…/#token=…</code> link from the terminal running the
          daemon.
        </p>
      </div>
    </main>
  );
}

export function TextPanel({ panel }: PanelProps): ReactNode {
  return <p className="dk-panel-text">{panel.value.description ?? ""}</p>;
}

function UnavailablePanel({ reason }: { reason: string }): ReactNode {
  return (
    <p className="dk-panel-unavailable" role="note">
      {reason}
    </p>
  );
}

class PanelBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (this.state.failed) return <UnavailablePanel reason="This panel hit an error." />;
    return this.props.children;
  }
}

/** Pack panels, each in its own card. A panel that breaks only breaks itself. */
export function PanelGrid(props: {
  panels: readonly PanelView[];
  workspaceId: string;
  registry: PanelRegistry;
}): ReactNode {
  if (props.panels.length === 0) return null;
  return (
    <section className="dk-panels" aria-label="Panels">
      {props.panels.map((panel) => {
        const Render = props.registry.get(panel.value.component);
        return (
          <article
            key={panel.id}
            className="dk-panel"
            data-size={panel.value.size}
            aria-label={panel.value.title}
            data-panel-id={panel.id}
          >
            <h3 className="dk-panel-title">{panel.value.title}</h3>
            {Render ? (
              <PanelBoundary>
                <Render panel={panel} workspaceId={props.workspaceId} />
              </PanelBoundary>
            ) : (
              <UnavailablePanel reason="This panel's component is not available in this build." />
            )}
          </article>
        );
      })}
    </section>
  );
}

export function ApprovalsList(props: {
  pending: readonly PendingActionView[];
  unsent?: readonly UnsentActionView[];
  busy: string | null;
  onApprove: (id: string, note: string) => void;
  onReject: (id: string, note: string) => void;
  onDismiss?: (id: string) => void;
}): ReactNode {
  const unsent = props.unsent ?? [];
  return (
    <section className="dk-page dk-page-narrow" aria-labelledby="approvals-title">
      <PageHeader
        id="approvals-title"
        title="Approvals"
        subtitle="Actions waiting for your OK. Nothing runs until you approve it."
      />
      {unsent.length > 0 ? (
        <ul className="dk-approvals dk-unsent" aria-label="Did not go through">
          {unsent.map((u) => (
            <UnsentItem
              key={u.id}
              item={u}
              busy={props.busy === u.id}
              onDismiss={() => props.onDismiss?.(u.id)}
            />
          ))}
        </ul>
      ) : null}
      {props.pending.length === 0 && unsent.length > 0 ? null : props.pending.length === 0 ? (
        <EmptyState icon="inbox" title="All clear">
          Nothing waiting for approval. When something needs your OK, it shows up here.
        </EmptyState>
      ) : (
        <ul className="dk-approvals">
          {props.pending.map((p) => (
            <ApprovalItem
              key={p.id}
              item={p}
              busy={props.busy === p.id}
              onApprove={props.onApprove}
              onReject={props.onReject}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** Something the owner approved that did not clearly go through, with its text so it is not lost. */
function UnsentItem(props: {
  item: UnsentActionView;
  busy: boolean;
  onDismiss: () => void;
}): ReactNode {
  const u = props.item;
  const uncertain = u.state === "uncertain";
  const what = uncertain
    ? "This may have been sent. Look there before you send it again."
    : "This was not sent.";
  return (
    <li className="dk-approval" data-unsent-id={u.id}>
      <div className="dk-approval-text">
        <h2 className="dk-approval-title">{u.title}</h2>
        {u.summary ? <p className="dk-approval-summary">{u.summary}</p> : null}
        <p className="dk-approval-meta">
          <span>
            {"Action "}
            <code>{u.action.type}</code>
          </span>
          <span>
            {"Target "}
            <code>{u.action.target}</code>
          </span>
          <time dateTime={u.updated_at}>{formatTime(u.updated_at)}</time>
        </p>
      </div>
      <p className="dk-callout" data-tone={uncertain ? "warn" : "danger"} role="alert">
        {`${what} Reason: ${u.reason}`}
      </p>
      <div className="dk-approval-foot dk-approval-foot-end">
        <button type="button" className="dk-btn" disabled={props.busy} onClick={props.onDismiss}>
          Dismiss
        </button>
      </div>
    </li>
  );
}

function ApprovalItem(props: {
  item: PendingActionView;
  busy: boolean;
  onApprove: (id: string, note: string) => void;
  onReject: (id: string, note: string) => void;
}): ReactNode {
  const [note, setNote] = useState("");
  const p = props.item;
  const noteId = `note-${p.id}`;
  const blockedId = `blocked-${p.id}`;
  return (
    <li className="dk-approval" data-pending-id={p.id}>
      <div className="dk-approval-head">
        <span className="dk-approval-icon" aria-hidden="true">
          <Icon name="inbox" />
        </span>
        <div className="dk-approval-text">
          <h2 className="dk-approval-title">{p.title}</h2>
          {p.summary ? <p className="dk-approval-summary">{p.summary}</p> : null}
          <p className="dk-approval-meta">
            <span>
              {"Action "}
              <code>{p.action.type}</code>
            </span>
            <span>
              {"Target "}
              <code>{p.action.target}</code>
            </span>
            <span>{`From ${p.requested_by.id}`}</span>
            <span>
              {"Expires "}
              <time dateTime={p.expires_at} title={formatTime(p.expires_at)}>
                {formatUntil(p.expires_at)}
              </time>
            </span>
          </p>
        </div>
      </div>
      <details className="dk-disclosure">
        <summary>
          <Icon name="chevronRight" />
          Exactly what will run
        </summary>
        <pre className="dk-pre">{JSON.stringify(p.action.params, null, 2)}</pre>
      </details>
      {p.blocked ? (
        <p id={blockedId} className="dk-callout" data-tone="warn" role="note">
          {p.blocked}
        </p>
      ) : null}
      <div className="dk-approval-foot">
        <div className="dk-field">
          <label className="dk-label" htmlFor={noteId}>
            Note (optional)
          </label>
          <input
            id={noteId}
            className="dk-input"
            value={note}
            maxLength={500}
            placeholder="Saved in the audit log"
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        <button
          type="button"
          className="dk-btn"
          disabled={props.busy}
          onClick={() => props.onReject(p.id, note)}
        >
          Reject
        </button>
        <button
          type="button"
          className="dk-btn dk-btn-primary"
          disabled={props.busy || Boolean(p.blocked)}
          aria-describedby={p.blocked ? blockedId : undefined}
          onClick={() => props.onApprove(p.id, note)}
        >
          <Icon name="check" />
          Approve
        </button>
      </div>
    </li>
  );
}

const OUTCOME_TONE: Record<string, "ok" | "attention" | "danger" | "neutral"> = {
  ok: "ok",
  denied: "attention",
  error: "danger",
  info: "neutral",
};

export function AuditTable(props: {
  entries: readonly AuditEntryView[];
  total: number;
  filter: string;
  onFilter: (value: string) => void;
}): ReactNode {
  const rows = [...props.entries].reverse();
  return (
    <section className="dk-page" aria-labelledby="audit-title">
      <PageHeader
        id="audit-title"
        title="Audit log"
        subtitle="Every action DeskOS and its packs took or were refused, newest first."
      />
      <div className="dk-toolbar">
        <label htmlFor="audit-filter" className="dk-visually-hidden">
          Filter by action
        </label>
        <div className="dk-search">
          <Icon name="search" />
          <input
            id="audit-filter"
            className="dk-input"
            placeholder="Filter by action, for example approval.*"
            value={props.filter}
            onChange={(e) => props.onFilter(e.target.value)}
          />
        </div>
        <p className="dk-muted">
          {`Showing ${rows.length} of ${props.total}, newest first.${
            props.filter === "" ? " Without regular syncs: filter by connector.read for those." : ""
          }`}
        </p>
      </div>
      {rows.length === 0 ? (
        <EmptyState icon="log" title="Nothing logged yet" />
      ) : (
        <div className="dk-table-card">
          <table className="dk-table dk-audit">
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Action</th>
                <th scope="col">Outcome</th>
                <th scope="col">Actor</th>
                <th scope="col">Target</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => (
                <tr key={e.id} data-action={e.action}>
                  <td className="dk-quiet">
                    <time dateTime={e.at}>{formatTime(e.at)}</time>
                  </td>
                  <td>
                    <code>{e.action}</code>
                  </td>
                  <td>
                    <StatusDot tone={OUTCOME_TONE[e.outcome] ?? "neutral"} label={e.outcome} />
                  </td>
                  <td className="dk-quiet">{`${e.actor.type}: ${e.actor.id}`}</td>
                  <td className="dk-audit-target">{e.target ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function CommandPaletteView(props: {
  query: string;
  commands: readonly PaletteCommand[];
  selected: number;
  onQuery: (q: string) => void;
  onMove: (delta: number) => void;
  onRun: (command: PaletteCommand) => void;
  onClose: () => void;
}): ReactNode {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click on the backdrop closes; Escape does the same from the keyboard
    <div
      className="dk-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <section className="dk-palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="dk-palette-head">
          <Icon name="search" />
          <input
            className="dk-palette-input"
            aria-label="Search commands"
            placeholder="Search commands, or type a question"
            // biome-ignore lint/a11y/noAutofocus: the palette exists to be typed into
            autoFocus
            value={props.query}
            onChange={(e) => props.onQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") props.onClose();
              else if (e.key === "ArrowDown") {
                e.preventDefault();
                props.onMove(1);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                props.onMove(-1);
              } else if (e.key === "Enter") {
                e.preventDefault();
                const command = props.commands[props.selected];
                if (command) props.onRun(command);
              }
            }}
          />
          <kbd className="dk-kbd">Esc</kbd>
        </div>
        <ul className="dk-palette-list" aria-label="Commands">
          {props.commands.map((c, i) => (
            <li key={c.id}>
              <button
                type="button"
                className="dk-command"
                aria-current={i === props.selected ? "true" : undefined}
                onClick={() => props.onRun(c)}
              >
                <span>{c.title}</span>
                {c.hint ? <kbd className="dk-kbd">{c.hint}</kbd> : null}
              </button>
            </li>
          ))}
          {props.commands.length === 0 ? (
            <li className="dk-palette-none">No matching commands.</li>
          ) : null}
        </ul>
        <div className="dk-palette-foot" aria-hidden="true">
          <span>
            <kbd className="dk-kbd">↑</kbd>
            <kbd className="dk-kbd">↓</kbd>
            to move
          </span>
          <span>
            <kbd className="dk-kbd">Enter</kbd>
            to run
          </span>
        </div>
      </section>
    </div>
  );
}
