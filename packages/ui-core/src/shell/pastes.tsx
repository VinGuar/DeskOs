import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  type ConnectorProblemView,
  type ConnectorView,
  type DaemonClient,
  DaemonError,
  type PasteInputView,
  type PasteView,
} from "../api/client.ts";
import { count, formatRelative, formatTime } from "./format.ts";
import { Icon } from "./icons.tsx";
import { EmptyState, PageHeader } from "./ui.tsx";

/**
 * Pastes: email and chat the owner puts in by hand, for services that cannot
 * be connected (SPEC section 8). Everything a paste holds was written by
 * others: it is shown as plain text, never as markdown.
 */

const PROVIDER = "paste";
/** What the daemon takes in one request. */
const MAX_BODY_BYTES = 64 * 1024;
const TOO_LARGE =
  "This is too long to paste: 64 KB at most. Paste it in parts, or save an email as an .eml file and import it from a folder.";

export interface PasteDraft {
  text: string;
  from: string;
  /** As the date field gives it: local time, like `2026-12-23T10:00`. */
  at: string;
  subject: string;
  channel: string;
}

export const EMPTY_DRAFT: PasteDraft = { text: "", from: "", at: "", subject: "", channel: "" };

export interface PasteNotice {
  tone: "ok" | "danger";
  text: string;
}

export interface PastesState {
  /** Where the owner can paste. Null: not known yet. */
  places: ConnectorView[] | null;
  /** Entries in the config that could not be used. */
  problems: ConnectorProblemView[];
  /** The place that is picked. */
  placeId: string | null;
  /** Null: not known yet. */
  pastes: PasteView[] | null;
  draft: PasteDraft;
  /** `save`, or `delete:<paste id>`. */
  busy: string | null;
  /** Why something could not be loaded. */
  error: string | null;
  notice: PasteNotice | null;
}

const EMPTY: PastesState = {
  places: null,
  problems: [],
  placeId: null,
  pastes: null,
  draft: EMPTY_DRAFT,
  busy: null,
  error: null,
  notice: null,
};

/** What to send, or what is wrong with it. Fields of the other kind stay behind. */
export function pasteInput(
  kind: string,
  draft: PasteDraft,
): { ok: true; input: PasteInputView } | { ok: false; message: string } {
  if (draft.text.trim() === "") return { ok: false, message: "Paste some text first." };
  const input: PasteInputView = { text: draft.text };
  const from = draft.from.trim();
  if (from !== "") input.from = from;
  if (draft.at !== "") {
    const at = new Date(draft.at);
    if (Number.isNaN(at.getTime()) || at.getFullYear() > 9998) {
      return { ok: false, message: "That date is not valid." };
    }
    input.at = at.toISOString();
  }
  const subject = draft.subject.trim();
  if (kind === "email" && subject !== "") input.subject = subject;
  const channel = draft.channel.trim();
  if (kind === "chat" && channel !== "") input.channel = channel;
  // Checked here too: a refusal of a large body can reach the page as a lost connection.
  if (new TextEncoder().encode(JSON.stringify(input)).length > MAX_BODY_BYTES) {
    return { ok: false, message: TOO_LARGE };
  }
  return { ok: true, input };
}

export function pasteErrorText(err: unknown): string {
  if (!(err instanceof DaemonError)) return "Request failed.";
  if (err.status === 413) return TOO_LARGE;
  switch (err.code) {
    case "network":
      return "The daemon did not answer. Is it running?";
    case "bad_paste":
      return `Not saved: ${err.detail ?? "this cannot be read"}.`;
    case "disabled":
      return "Not saved: this connector is turned off in config.json.";
    case "unknown_connector":
    case "no_pastes":
      return "Nothing can be pasted here any more. Reload the page.";
    case "unknown_paste":
      return "That paste was already deleted.";
    default:
      return `Request failed (${err.code}).`;
  }
}

export interface PastesController {
  state: PastesState;
  /** Reads the list again. */
  refresh: () => void;
  pick: (id: string) => void;
  change: (patch: Partial<PasteDraft>) => void;
  save: () => Promise<void>;
  remove: (id: string) => Promise<void>;
}

/** Lives in the shell, so a half-written paste survives a look at another view. */
export function usePastes(opts: {
  client: DaemonClient;
  workspaceId: string | null;
  /** Gets a rejected token. */
  onUnauthorized: (err: unknown) => void;
  initial?: Partial<PastesState>;
}): PastesController {
  const { client, workspaceId, onUnauthorized } = opts;
  const [state, setState] = useState<PastesState>(() => ({ ...EMPTY, ...opts.initial }));
  const { placeId, places, draft } = state;
  // What is on screen now, so an answer for another workspace or place is dropped.
  const shown = useRef({ ws: workspaceId, place: placeId });

  const patch = useCallback((p: Partial<PastesState>) => setState((s) => ({ ...s, ...p })), []);

  const explain = useCallback(
    (err: unknown): string => {
      if (err instanceof DaemonError && err.status === 401) onUnauthorized(err);
      return pasteErrorText(err);
    },
    [onUnauthorized],
  );

  const load = useCallback(
    async (ws: string, place: string) => {
      const isShown = () => shown.current.ws === ws && shown.current.place === place;
      try {
        const pastes = await client.pastes(ws, place);
        if (isShown()) patch({ pastes, error: null });
      } catch (err) {
        if (isShown()) patch({ error: explain(err) });
      }
    },
    [client, patch, explain],
  );

  useEffect(() => {
    shown.current = { ws: workspaceId, place: null };
    setState({ ...EMPTY });
    if (workspaceId === null) return;
    client.connectors(workspaceId).then(
      (r) => {
        if (shown.current.ws !== workspaceId) return;
        const found = r.connectors.filter((c) => c.provider === PROVIDER);
        const problems = r.problems.filter((p) => p.provider === PROVIDER);
        const place = (found.find((c) => c.config.enabled) ?? found[0])?.id ?? null;
        shown.current = { ws: workspaceId, place };
        patch({ places: found, problems, placeId: place });
        if (place !== null) void load(workspaceId, place);
      },
      (err: unknown) => {
        if (shown.current.ws === workspaceId) patch({ places: [], error: explain(err) });
      },
    );
  }, [client, workspaceId, patch, explain, load]);

  const refresh = useCallback(() => {
    const { ws, place } = shown.current;
    if (ws !== null && place !== null) void load(ws, place);
  }, [load]);

  const pick = useCallback(
    (id: string) => {
      const { ws } = shown.current;
      if (ws === null) return;
      shown.current = { ws, place: id };
      patch({ placeId: id, pastes: null, notice: null, error: null });
      void load(ws, id);
    },
    [load, patch],
  );

  const change = useCallback(
    (p: Partial<PasteDraft>) =>
      setState((s) => ({ ...s, draft: { ...s.draft, ...p }, notice: null })),
    [],
  );

  const save = useCallback(async () => {
    const { ws, place } = shown.current;
    const kind = places?.find((c) => c.id === place)?.kind;
    if (ws === null || place === null || kind === undefined) return;
    const read = pasteInput(kind, draft);
    if (!read.ok) {
      patch({ notice: { tone: "danger", text: read.message } });
      return;
    }
    const isShown = () => shown.current.ws === ws && shown.current.place === place;
    patch({ busy: "save", notice: null });
    try {
      const { is_new } = await client.addPaste(ws, place, read.input);
      if (!isShown()) return;
      const text = is_new ? "Saved." : "You pasted this before, so nothing was added.";
      patch({ busy: null, draft: EMPTY_DRAFT, notice: { tone: "ok", text } });
      await load(ws, place);
    } catch (err) {
      // The draft stays, to fix or to try again.
      if (isShown()) patch({ busy: null, notice: { tone: "danger", text: explain(err) } });
    }
  }, [client, places, draft, patch, explain, load]);

  const remove = useCallback(
    async (id: string) => {
      const { ws, place } = shown.current;
      if (ws === null || place === null) return;
      const isShown = () => shown.current.ws === ws && shown.current.place === place;
      patch({ busy: `delete:${id}`, notice: null });
      let notice: PasteNotice = { tone: "ok", text: "Deleted." };
      try {
        await client.deletePaste(ws, place, id);
      } catch (err) {
        notice = { tone: "danger", text: explain(err) };
      }
      if (!isShown()) return;
      patch({ busy: null, notice });
      await load(ws, place);
    },
    [client, patch, explain, load],
  );

  return { state, refresh, pick, change, save, remove };
}

const kindName = (kind: string): string =>
  kind === "email" ? "Email" : kind === "chat" ? "Chat" : kind;

const EXAMPLE = `"connectors": [
  { "id": "pasted-chat", "kind": "chat", "provider": "paste", "capabilities": ["read"] },
  { "id": "pasted-email", "kind": "email", "provider": "paste", "capabilities": ["read"] }
]`;

export function PastesView(props: {
  state: PastesState;
  onPick: (id: string) => void;
  onChange: (patch: Partial<PasteDraft>) => void;
  onSave: () => void;
  onDelete: (id: string) => void;
}): ReactNode {
  const { places, problems, placeId, pastes, busy, error, notice } = props.state;
  const place = places?.find((c) => c.id === placeId) ?? null;
  return (
    <section className="dk-page dk-page-narrow" aria-labelledby="pastes-title">
      <PageHeader
        id="pastes-title"
        title="Pastes"
        subtitle="Email and chat DeskOS cannot fetch itself. Pastes are kept on this computer. Ask does not read them yet."
      />
      <div className="dk-pastes">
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
        {places === null ? (
          <p className="dk-loading">Loading…</p>
        ) : place === null ? (
          error ? null : (
            <EmptyState icon="inbox" title="No place for pastes yet">
              <p>Add one to this workspace in config.json, for chat, email, or both:</p>
              <pre className="dk-pre dk-paste-example">{EXAMPLE}</pre>
              <p>Then restart DeskOS.</p>
            </EmptyState>
          )
        ) : (
          <>
            <PasteForm
              state={props.state}
              places={places}
              place={place}
              onPick={props.onPick}
              onChange={props.onChange}
              onSave={props.onSave}
            />
            {notice ? (
              <p
                className="dk-callout"
                data-tone={notice.tone === "danger" ? "danger" : undefined}
                role={notice.tone === "danger" ? "alert" : "status"}
              >
                <Icon name={notice.tone === "danger" ? "alert" : "check"} />
                <span>{notice.text}</span>
              </p>
            ) : null}
            <section className="dk-section" aria-labelledby="pastes-list-title">
              <div className="dk-section-head">
                <h2 className="dk-section-title" id="pastes-list-title">
                  Pasted so far
                </h2>
                {pastes && pastes.length > 0 ? (
                  <span className="dk-muted dk-small">{count(pastes.length, "paste")}</span>
                ) : null}
              </div>
              {pastes === null ? (
                error ? null : (
                  <p className="dk-loading">Loading…</p>
                )
              ) : pastes.length === 0 ? (
                <p className="dk-muted">Nothing pasted here yet.</p>
              ) : (
                <ul className="dk-paste-list" aria-labelledby="pastes-list-title">
                  {pastes.map((p) => (
                    <PasteRow
                      key={p.id}
                      paste={p}
                      isDeleting={busy === `delete:${p.id}`}
                      onDelete={props.onDelete}
                    />
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
    </section>
  );
}

function PasteForm(props: {
  state: PastesState;
  places: readonly ConnectorView[];
  place: ConnectorView;
  onPick: (id: string) => void;
  onChange: (patch: Partial<PasteDraft>) => void;
  onSave: () => void;
}): ReactNode {
  const { places, place, onChange } = props;
  const { draft, busy } = props.state;
  const isEmail = place.kind === "email";
  const isOff = !place.config.enabled;
  const saving = busy === "save";
  return (
    <form
      className="dk-card dk-paste-form"
      aria-label="New paste"
      onSubmit={(e) => {
        e.preventDefault();
        props.onSave();
      }}
    >
      {places.length > 1 ? (
        <label className="dk-field">
          <span className="dk-label">Paste into</span>
          <select
            className="dk-input"
            value={place.id}
            disabled={busy !== null}
            onChange={(e) => props.onPick(e.target.value)}
          >
            {places.map((c) => (
              <option key={c.id} value={c.id}>
                {`${kindName(c.kind)} (${c.id})`}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {isOff ? (
        <p className="dk-callout" role="note">
          <Icon name="info" />
          <span>{`"${place.id}" is turned off in config.json, so nothing can be added. You can still delete.`}</span>
        </p>
      ) : (
        <>
          <label className="dk-field">
            <span className="dk-label">{isEmail ? "Email text" : "Chat text"}</span>
            <textarea
              className="dk-input"
              rows={8}
              value={draft.text}
              readOnly={saving}
              placeholder={isEmail ? "Paste the email here" : "Paste one message or a conversation"}
              onChange={(e) => onChange({ text: e.target.value })}
            />
          </label>
          <p className="dk-muted dk-small">
            {isEmail
              ? 'Pasted with its headers ("Show original" in Gmail), an email needs nothing below. Otherwise fill in what you know.'
              : "The rest is optional."}
          </p>
          <div className="dk-paste-fields">
            <label className="dk-field">
              <span className="dk-label">From</span>
              <input
                className="dk-input"
                value={draft.from}
                maxLength={1000}
                readOnly={saving}
                placeholder={isEmail ? "Sam <sam@example.com>" : "Sam"}
                onChange={(e) => onChange({ from: e.target.value })}
              />
            </label>
            {isEmail ? (
              <label className="dk-field">
                <span className="dk-label">Subject</span>
                <input
                  className="dk-input"
                  value={draft.subject}
                  maxLength={1000}
                  readOnly={saving}
                  onChange={(e) => onChange({ subject: e.target.value })}
                />
              </label>
            ) : (
              <label className="dk-field">
                <span className="dk-label">Channel or group</span>
                <input
                  className="dk-input"
                  value={draft.channel}
                  maxLength={1000}
                  readOnly={saving}
                  onChange={(e) => onChange({ channel: e.target.value })}
                />
              </label>
            )}
            <label className="dk-field">
              <span className="dk-label">Sent</span>
              <input
                className="dk-input"
                type="datetime-local"
                max="9998-12-31T23:59"
                value={draft.at}
                readOnly={saving}
                onChange={(e) => onChange({ at: e.target.value })}
              />
            </label>
          </div>
          <div className="dk-paste-actions">
            <button
              type="submit"
              className="dk-btn dk-btn-primary"
              disabled={busy !== null || draft.text.trim() === ""}
            >
              {saving ? "Saving…" : "Save paste"}
            </button>
          </div>
        </>
      )}
    </form>
  );
}

function PasteRow(props: {
  paste: PasteView;
  isDeleting: boolean;
  onDelete: (id: string) => void;
}): ReactNode {
  const { paste } = props;
  const [confirming, setConfirming] = useState(false);
  const about = [paste.from, paste.channel].filter(Boolean).join(" in ");
  const title = paste.subject || about || "No sender given";
  const sent = paste.occurred_at ? `Sent ${formatTime(paste.occurred_at)}. ` : "";
  return (
    <li className="dk-paste" data-paste-id={paste.id}>
      <div className="dk-paste-text">
        <p className="dk-paste-title">{title}</p>
        {paste.subject && about ? <p className="dk-paste-about">{about}</p> : null}
        <p className="dk-paste-snippet">{paste.snippet}</p>
        <p className="dk-paste-about" title={formatTime(paste.pasted_at)}>
          {`${sent}Pasted ${formatRelative(paste.pasted_at)}`}
        </p>
      </div>
      <div className="dk-paste-row-actions">
        {confirming ? (
          <>
            <span className="dk-confirm-text">Delete this paste and its text?</span>
            <button type="button" className="dk-btn dk-btn-sm" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="dk-btn dk-btn-sm dk-btn-danger-solid"
              onClick={() => {
                setConfirming(false);
                props.onDelete(paste.id);
              }}
            >
              Delete
            </button>
          </>
        ) : (
          <button
            type="button"
            className="dk-btn dk-btn-ghost dk-btn-sm dk-btn-icon dk-btn-danger"
            aria-label={`Delete paste: ${title}`}
            title="Delete"
            disabled={props.isDeleting}
            onClick={() => setConfirming(true)}
          >
            <Icon name="trash" />
          </button>
        )}
      </div>
    </li>
  );
}
