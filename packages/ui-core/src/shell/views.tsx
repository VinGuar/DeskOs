import { Component, type ReactNode, useState } from "react";
import type { AuditEntryView, PanelView, PendingActionView } from "../api/client.ts";
import type { PaletteCommand } from "../palette/palette.ts";
import type { PanelProps, PanelRegistry } from "../panels/registry.ts";

export function NoToken(): ReactNode {
  return (
    <main className="dk-empty" aria-labelledby="no-token-title">
      <h1 id="no-token-title">DeskOS</h1>
      <p>This page needs the link the daemon printed when it started.</p>
      <p>
        Open the <code>http://127.0.0.1:…/#token=…</code> link from the terminal running the daemon.
      </p>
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

export function PanelGrid(props: {
  panels: readonly PanelView[];
  workspaceId: string;
  registry: PanelRegistry;
}): ReactNode {
  if (props.panels.length === 0) {
    return (
      <section className="dk-empty" aria-label="Dashboard">
        <p>No panels yet. Panels appear here when a pack that provides them is enabled.</p>
      </section>
    );
  }
  return (
    <section className="dk-grid" aria-label="Dashboard">
      {props.panels.map((panel) => {
        const Render = props.registry.get(panel.value.component);
        return (
          <article
            key={panel.id}
            className={`dk-panel dk-panel-${panel.value.size}`}
            aria-label={panel.value.title}
            data-panel-id={panel.id}
          >
            <h2>{panel.value.title}</h2>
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
  busy: string | null;
  onApprove: (id: string, note: string) => void;
  onReject: (id: string, note: string) => void;
}): ReactNode {
  if (props.pending.length === 0) {
    return (
      <section className="dk-empty" aria-label="Approvals">
        <p>Nothing waiting for approval.</p>
      </section>
    );
  }
  return (
    <section aria-label="Approvals">
      <ul className="dk-list">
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
    </section>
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
  return (
    <li className="dk-card" data-pending-id={p.id}>
      <h2>{p.title}</h2>
      {p.summary ? <p>{p.summary}</p> : null}
      <dl className="dk-facts">
        <dt>Action</dt>
        <dd>
          <code>{p.action.type}</code>
        </dd>
        <dt>Target</dt>
        <dd>
          <code>{p.action.target}</code>
        </dd>
        <dt>Requested by</dt>
        <dd>{p.requested_by.id}</dd>
        <dt>Expires</dt>
        <dd>
          <time dateTime={p.expires_at}>{formatTime(p.expires_at)}</time>
        </dd>
      </dl>
      <details>
        <summary>Exactly what will run</summary>
        <pre className="dk-pre">{JSON.stringify(p.action.params, null, 2)}</pre>
      </details>
      <label htmlFor={noteId}>Note (optional)</label>
      <input
        id={noteId}
        className="dk-input"
        value={note}
        maxLength={500}
        onChange={(e) => setNote(e.target.value)}
      />
      <div className="dk-actions">
        <button
          type="button"
          className="dk-button dk-primary"
          disabled={props.busy}
          onClick={() => props.onApprove(p.id, note)}
        >
          Approve
        </button>
        <button
          type="button"
          className="dk-button"
          disabled={props.busy}
          onClick={() => props.onReject(p.id, note)}
        >
          Reject
        </button>
      </div>
    </li>
  );
}

export function AuditTable(props: {
  entries: readonly AuditEntryView[];
  total: number;
  filter: string;
  onFilter: (value: string) => void;
}): ReactNode {
  const rows = [...props.entries].reverse();
  return (
    <section aria-label="Audit log">
      <label htmlFor="audit-filter">Filter by action</label>
      <input
        id="audit-filter"
        className="dk-input"
        placeholder="for example approval.*"
        value={props.filter}
        onChange={(e) => props.onFilter(e.target.value)}
      />
      <p className="dk-muted">{`Showing ${rows.length} of ${props.total}, newest first.`}</p>
      <table className="dk-table">
        <thead>
          <tr>
            <th scope="col">Time</th>
            <th scope="col">Actor</th>
            <th scope="col">Action</th>
            <th scope="col">Outcome</th>
            <th scope="col">Target</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((e) => (
            <tr key={e.id} data-action={e.action}>
              <td>
                <time dateTime={e.at}>{formatTime(e.at)}</time>
              </td>
              <td>
                {e.actor.type}: {e.actor.id}
              </td>
              <td>
                <code>{e.action}</code>
              </td>
              <td className={`dk-outcome dk-outcome-${e.outcome}`}>{e.outcome}</td>
              <td>{e.target ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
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
    <div className="dk-overlay">
      <section className="dk-palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="dk-palette-head">
          <input
            className="dk-input"
            aria-label="Search commands"
            placeholder="Type a command"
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
          <button type="button" className="dk-button" onClick={props.onClose}>
            Close
          </button>
        </div>
        <ul className="dk-palette-list" aria-label="Commands">
          {props.commands.map((c, i) => (
            <li key={c.id}>
              <button
                type="button"
                className={i === props.selected ? "dk-command dk-selected" : "dk-command"}
                aria-current={i === props.selected ? "true" : undefined}
                onClick={() => props.onRun(c)}
              >
                <span>{c.title}</span>
                {c.hint ? <kbd>{c.hint}</kbd> : null}
              </button>
            </li>
          ))}
          {props.commands.length === 0 ? <li className="dk-muted">No matching commands.</li> : null}
        </ul>
      </section>
    </div>
  );
}

export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}
