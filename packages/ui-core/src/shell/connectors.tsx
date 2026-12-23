import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  type CheckedConnectorView,
  type ConnectorProblemView,
  type ConnectorView,
  type DaemonClient,
  DaemonError,
  type SignInStatusView,
  type StartedSignInView,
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
  /** The connector something is being asked for. */
  busy: string | null;
  error: string | null;
  /** What came of connecting or disconnecting one, shown at that connector. */
  notice: ConnectorNotice | null;
  /** Sign-ins that wait for the owner in another tab, by connector. */
  signingIn: Readonly<Record<string, StartedSignInView>>;
}

export interface ConnectorNotice {
  id: string;
  tone: "ok" | "warn" | "danger";
  text: string;
}

const EMPTY: ConnectorsState = {
  connectors: null,
  problems: [],
  busy: null,
  error: null,
  notice: null,
  signingIn: {},
};

/** How often a sign-in in another tab is asked about. */
const SIGN_IN_POLL_MS = 1000;

/** What connects one, as the view needs it. */
interface Way {
  /** What is stored, in the owner's words. */
  stored: string;
  fields: SecretField[];
  /** The button that sends the form. */
  send: string;
  /** The button that opens the form for one that is connected. */
  change: string;
  /** Said when something is stored already. */
  replacing: string | null;
  /** What disconnecting does at the service. */
  service: string;
  /** Says that the field may stay empty. */
  optional?: boolean;
  /** The form can be sent with nothing in it. */
  canBeEmpty: boolean;
}

interface SecretField {
  label: string;
  isRequired: boolean;
}

const NOTHING_CHANGES = "Nothing changes at the service.";

/** Null: there is nothing to connect. */
export function wayOf(c: ConnectorView): Way | null {
  const pasted = { service: NOTHING_CHANGES, send: "Connect", canBeEmpty: false };
  switch (c.auth) {
    case "token":
      return {
        ...pasted,
        stored: "token",
        fields: [{ label: "Token", isRequired: true }],
        change: "Replace token",
        replacing: "For another account, disconnect first.",
      };
    case "address":
      return {
        ...pasted,
        stored: "address",
        fields: [{ label: "Secret address", isRequired: true }],
        change: "Replace address",
        replacing: "A different address deletes what the old one brought in.",
      };
    case "env":
      return {
        ...pasted,
        stored: "values",
        fields: (c.values ?? []).map(({ name, is_set }) => ({
          label: is_set ? `${name} (stored)` : name,
          isRequired: !is_set,
        })),
        change: "Change values",
        replacing: "Leave a stored one empty to keep it. For another account, disconnect first.",
      };
    case "sign_in":
      return {
        stored: c.has_client_secret ? "sign-in and client secret" : "sign-in",
        // Not required: whether a service wants one depends on how the client id was made.
        fields:
          c.has_client_secret === null
            ? []
            : [
                {
                  label: c.has_client_secret ? "Client secret (stored)" : "Client secret",
                  isRequired: false,
                },
              ],
        send: "Sign in",
        change: "Sign in again",
        optional: c.has_client_secret === false,
        replacing:
          c.has_client_secret === null
            ? "Signing in again deletes what came in and reads it anew."
            : "Leave a stored client secret empty to keep it. Signing in again deletes what came in and reads it anew.",
        service: "DeskOS also ends the sign-in at the service, where that is possible.",
        canBeEmpty: true,
      };
    default:
      return null;
  }
}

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
    case "bad_request":
      return "That cannot be right: it must be one line of plain text. Tokens, addresses, and client secrets are without spaces.";
    case "sign_in_failed":
      return `The sign-in could not start: ${err.detail ?? "no reason given"}`;
    case "secrets_unavailable":
      return err.detail ?? "The stored secrets cannot be opened.";
    default:
      return `Request failed (${err.code}).`;
  }
}

/** What went wrong last. A failed sync counts before a failed check: a good check may be older. */
function problemOf(c: ConnectorView): { kind: string; message: string } | null {
  if (!c.config.enabled) return null;
  const { status, message, checked_at } = c.health;
  const failed = c.sync.every_minutes === null ? null : c.sync.error;
  // Connected since: the next sync, which can be a while when paused, will say so too.
  const isMended =
    failed?.kind === "unauthorized" &&
    status === "ok" &&
    Date.parse(checked_at ?? "") > Date.parse(failed.at);
  if (failed && !isMended) return failed;
  // Nobody has tried it yet, for example because automation is paused.
  if (status === "unknown" && !c.has_secret && wayOf(c))
    return { kind: "unauthorized", message: "" };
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

/** What to say once what connects it is stored. The row shows what is wrong, if anything. */
export function connectedNotice(c: CheckedConnectorView, paused: boolean): ConnectorNotice {
  const { status } = c.health;
  if (!c.config.enabled) {
    return { id: c.id, tone: "ok", text: "Saved. This connector is turned off in config.json." };
  }
  if (status !== "ok" && status !== "degraded") {
    const why = c.health.message ? `: ${c.health.message}` : ".";
    return { id: c.id, tone: "warn", text: `Saved, but it does not work yet${why}` };
  }
  const next = paused ? " It is read once automation is resumed." : "";
  return { id: c.id, tone: "ok", text: `Connected.${next}` };
}

export interface ConnectorsController {
  state: ConnectorsState;
  refresh: () => void;
  sync: (id: string) => Promise<void>;
  /** Stores a token or an address. True: it is stored. */
  connect: (id: string, secret: string) => Promise<boolean>;
  /** Stores values for its server, by name. True: they are stored. */
  setValues: (id: string, values: Readonly<Record<string, string>>) => Promise<boolean>;
  /**
   * Opens the service's sign-in page in a new tab and waits for its end. Call it right in the
   * owner's click: a browser blocks tabs opened later. An empty client secret is not sent.
   */
  signIn: (id: string, clientSecret: string) => Promise<void>;
  /** Stops waiting for a sign-in here. */
  stopWaiting: (id: string) => void;
  /** Deletes what connects it, and what it brought in. */
  disconnect: (id: string) => Promise<void>;
}

/** Lives in the shell: the sidebar counts what is not connected. */
export function useConnectors(opts: {
  client: DaemonClient;
  stream: EventStream | null;
  workspaceId: string | null;
  /** The kill switch is on. */
  paused: boolean;
  /** Gets a rejected token. */
  onUnauthorized: (err: unknown) => void;
  initial?: Partial<ConnectorsState>;
}): ConnectorsController {
  const { client, stream, workspaceId, paused, onUnauthorized } = opts;
  const [state, setState] = useState<ConnectorsState>(() => ({ ...EMPTY, ...opts.initial }));
  const shown = useRef(workspaceId);
  // The latest request. An older answer that comes in later is dropped.
  const latest = useRef(0);
  /** The sign-ins waited for, by connector. A new map for every workspace shown. */
  const waiting = useRef(new Map<string, number>());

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
    const waits = new Map<string, number>();
    waiting.current = waits;
    setState({ ...EMPTY });
    refresh();
    const unsubscribe =
      workspaceId === null || !stream
        ? null
        : stream.subscribe(workspaceId, ["scheduler.run.*"], (event) => {
            if ((event.payload as { kind?: unknown } | undefined)?.kind === SYNC_KIND) refresh();
          });
    return () => {
      waits.clear();
      unsubscribe?.();
    };
  }, [workspaceId, stream, refresh]);

  const sync = useCallback(
    async (id: string) => {
      const ws = shown.current;
      if (ws === null) return;
      patch({ busy: id, error: null, notice: null });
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

  /** Asks for something about one connector and shows what came of it there. True: it was done. */
  const run = useCallback(
    async (id: string, ask: (ws: string) => Promise<ConnectorNotice | null>): Promise<boolean> => {
      const ws = shown.current;
      if (ws === null) return false;
      patch({ busy: id, notice: null });
      let notice: ConnectorNotice | null;
      let isDone = false;
      try {
        notice = await ask(ws);
        isDone = true;
      } catch (err) {
        notice = { id, tone: "danger", text: explain(err) };
      }
      if (shown.current !== ws) return isDone;
      setState((s) => ({ ...s, busy: s.busy === id ? null : s.busy, notice }));
      refresh();
      return isDone;
    },
    [patch, explain, refresh],
  );

  // What the owner typed is only passed on, never put into the state.
  const connect = useCallback(
    (id: string, secret: string) =>
      run(id, async (ws) =>
        connectedNotice(await client.setConnectorToken(ws, id, secret), paused),
      ),
    [client, paused, run],
  );
  const setValues = useCallback(
    (id: string, values: Readonly<Record<string, string>>) =>
      run(id, async (ws) => connectedNotice(await client.setServerValues(ws, id, values), paused)),
    [client, paused, run],
  );
  const known = state.connectors;
  const disconnect = useCallback(
    async (id: string) => {
      const auth = known?.find((c) => c.id === id)?.auth;
      await run(id, async (ws) => {
        let text = "Disconnected.";
        if (auth === "sign_in") text = await client.signOutConnector(ws, id);
        else if (auth === "env") await client.setServerValues(ws, id, null);
        else await client.setConnectorToken(ws, id, null);
        return { id, tone: "ok", text };
      });
    },
    [client, known, run],
  );

  const stopWaiting = useCallback((id: string) => {
    waiting.current.delete(id);
    setState((s) => ({ ...s, signingIn: without(s.signingIn, id) }));
  }, []);

  /** Until the sign-in ends, the owner stops waiting, or another workspace is shown. */
  const waitForSignIn = useCallback(
    async (ws: string, id: string, attempt: number) => {
      const waits = waiting.current;
      let notice: ConnectorNotice | null = null;
      while (notice === null) {
        await new Promise((resolve) => setTimeout(resolve, SIGN_IN_POLL_MS));
        if (waits.get(id) !== attempt) return;
        try {
          notice = signInNotice(await client.signInStatus(ws, id), attempt, paused);
        } catch (err) {
          notice = { id, tone: "danger", text: explain(err) };
        }
        if (waits.get(id) !== attempt) return;
      }
      stopWaiting(id);
      patch({ notice });
      refresh();
    },
    [client, paused, explain, stopWaiting, patch, refresh],
  );

  const signIn = useCallback(
    async (id: string, clientSecret: string) => {
      const tab = openTab();
      const waits = waiting.current;
      let started: StartedSignInView | null = null;
      let startedIn = "";
      await run(id, async (ws) => {
        if (clientSecret !== "") await client.setClientSecret(ws, id, clientSecret);
        started = await client.startSignIn(ws, id);
        startedIn = ws;
        return null;
      });
      const page = started as StartedSignInView | null;
      // It did not start, or the owner went to another workspace meanwhile.
      if (page === null || waiting.current !== waits) return tab?.close();
      waits.set(id, page.attempt);
      setState((s) => ({ ...s, signingIn: { ...s.signingIn, [id]: page } }));
      tab?.show(page.url);
      void waitForSignIn(startedIn, id, page.attempt);
    },
    [client, run, waitForSignIn],
  );

  return { state, refresh, sync, connect, setValues, signIn, stopWaiting, disconnect };
}

function without<T>(all: Readonly<Record<string, T>>, id: string): Record<string, T> {
  return Object.fromEntries(Object.entries(all).filter(([key]) => key !== id));
}

/** An empty tab, for a page whose address is not known yet. Null: the browser blocked it. */
function openTab(): { show: (url: string) => void; close: () => void } | null {
  const tab = window.open("", "_blank");
  if (!tab) return null;
  // The page that comes must not reach back into DeskOS.
  tab.opener = null;
  return {
    show: (url) => tab.location.replace(url),
    close: () => tab.close(),
  };
}

/** What came of a sign-in. Null: it is still open. */
export function signInNotice(
  { sign_in, connector }: SignInStatusView,
  attempt: number,
  paused: boolean,
): ConnectorNotice | null {
  const { id } = connector;
  if (sign_in.attempt !== attempt) {
    const text = "This sign-in is over: a newer one took its place, or it was removed.";
    return { id, tone: "warn", text };
  }
  if (sign_in.state === "waiting") return null;
  if (sign_in.state === "done") return connectedNotice(connector, paused);
  return { id, tone: "danger", text: `Not signed in: ${sign_in.detail ?? "no reason given"}` };
}

export type ConnectorActions = Pick<
  ConnectorsController,
  "sync" | "connect" | "setValues" | "signIn" | "stopWaiting" | "disconnect"
>;

export function ConnectorsView(props: {
  state: ConnectorsState;
  /** The kill switch is on: nothing is synced. */
  paused: boolean;
  actions: ConnectorActions;
}): ReactNode {
  const { connectors, problems, busy, error, notice } = props.state;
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
                paused={props.paused}
                isBusy={busy === c.id}
                notice={notice?.id === c.id ? notice : null}
                signingIn={props.state.signingIn[c.id] ?? null}
                actions={props.actions}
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
  paused: boolean;
  isBusy: boolean;
  notice: ConnectorNotice | null;
  signingIn: StartedSignInView | null;
  actions: ConnectorActions;
}): ReactNode {
  const { connector: c, paused, isBusy, notice, signingIn, actions } = props;
  const { sync } = c;
  const [open, setOpen] = useState<"change" | "disconnect" | null>(null);
  const way = wayOf(c);
  const mustConnect = needsConnecting(c);
  const name = `${c.label} (${c.id})`;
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
        <p
          className="dk-connector-facts"
          title={sync.last_ok_at ? `Last synced ${formatTime(sync.last_ok_at)}` : undefined}
        >
          {factsOf(c, paused)}
        </p>
        {notice ? (
          <p
            className="dk-callout"
            data-tone={notice.tone === "ok" ? undefined : notice.tone}
            role={notice.tone === "danger" ? "alert" : "status"}
          >
            <Icon name={notice.tone === "ok" ? "check" : "alert"} />
            <span>{notice.text}</span>
          </p>
        ) : null}
        {signingIn ? (
          <>
            <p className="dk-connector-problem" role="status">
              Sign in on the page in the other tab, within 5 minutes.
            </p>
            <div className="dk-connector-actions">
              <a
                className="dk-btn dk-btn-sm"
                href={signingIn.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open the sign-in page
              </a>
              <button
                type="button"
                className="dk-btn dk-btn-ghost dk-btn-sm"
                aria-label={`Start over: ${name}`}
                onClick={() => actions.stopWaiting(c.id)}
              >
                Start over
              </button>
            </div>
          </>
        ) : way && c.config.enabled && (mustConnect || open === "change") ? (
          <ConnectForm
            name={name}
            way={way}
            hint={c.has_secret ? way.replacing : null}
            isBusy={isBusy}
            onCancel={mustConnect ? null : () => setOpen(null)}
            onSend={async (typed) => {
              if (await send(c, typed, actions)) setOpen(null);
            }}
          />
        ) : null}
        {way && c.has_secret && !signingIn ? (
          open === "disconnect" ? (
            <div className="dk-connector-actions">
              <span className="dk-confirm-text">{disconnectQuestion(way, sync.items)}</span>
              <button type="button" className="dk-btn dk-btn-sm" onClick={() => setOpen(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="dk-btn dk-btn-sm dk-btn-danger-solid"
                onClick={() => {
                  setOpen(null);
                  void actions.disconnect(c.id);
                }}
              >
                Disconnect
              </button>
            </div>
          ) : open === null ? (
            <div className="dk-connector-actions">
              {c.config.enabled && !mustConnect ? (
                <button
                  type="button"
                  className="dk-btn dk-btn-ghost dk-btn-sm"
                  aria-label={`${way.change}: ${name}`}
                  disabled={isBusy}
                  onClick={() => setOpen("change")}
                >
                  {way.change}
                </button>
              ) : null}
              <button
                type="button"
                className="dk-btn dk-btn-ghost dk-btn-sm dk-btn-danger"
                aria-label={`Disconnect: ${name}`}
                disabled={isBusy}
                onClick={() => setOpen("disconnect")}
              >
                Disconnect
              </button>
            </div>
          ) : null
        ) : null}
      </div>
      {isRead ? (
        <button
          type="button"
          className="dk-btn dk-btn-sm"
          aria-label={`Sync now: ${c.label} (${c.id})`}
          disabled={paused || isBusy || sync.running || mustWait}
          onClick={() => void actions.sync(c.id)}
        >
          Sync now
        </button>
      ) : null}
    </li>
  );
}

/** Hands on what was typed, in the order of the form's fields. True: the form can close. */
async function send(
  c: ConnectorView,
  typed: readonly string[],
  actions: ConnectorActions,
): Promise<boolean> {
  if (c.auth === "sign_in") {
    // Nothing may come before this: the tab has to open in the click.
    await actions.signIn(c.id, typed[0] ?? "");
    return true;
  }
  if (c.auth === "env") {
    const given = (c.values ?? []).flatMap(({ name }, i) => (typed[i] ? [[name, typed[i]]] : []));
    return actions.setValues(c.id, Object.fromEntries(given));
  }
  return actions.connect(c.id, typed[0] ?? "");
}

/** Says what goes: what is stored to connect it, and with it what the connector brought in. */
export function disconnectQuestion(way: Pick<Way, "stored" | "service">, items: number): string {
  const kept = items > 0 ? ` and the ${count(items, "item")} kept from it` : "";
  return `Delete the stored ${way.stored}${kept}? ${way.service}`;
}

/**
 * Takes what connects one. The fields are left to the browser (no React state) and emptied
 * the moment they are sent, so what was typed is held nowhere, also when it is refused.
 */
function ConnectForm(props: {
  name: string;
  way: Way;
  hint: string | null;
  isBusy: boolean;
  /** Null: there is nothing to go back to. */
  onCancel: (() => void) | null;
  /** Called right in the event that sent the form. */
  onSend: (typed: string[]) => Promise<void>;
}): ReactNode {
  const { way, isBusy } = props;
  const about = [
    ...(way.fields.length > 0 ? ["Stored encrypted on this computer and not shown again."] : []),
    ...(way.optional ? ["Leave it empty if there is none."] : []),
    ...(way.send === "Sign in" ? ["The service's own page opens in a new tab."] : []),
    way.fields.length > 0
      ? "Where to get it: docs/RUNBOOK.md."
      : "The steps are in docs/RUNBOOK.md.",
    ...(props.hint ? [props.hint] : []),
  ];
  return (
    <form
      className="dk-connect-form"
      aria-label={`Connect ${props.name}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (isBusy) return;
        const inputs = [...e.currentTarget.querySelectorAll("input")];
        const typed = inputs.map((input) => input.value.trim());
        if (!way.canBeEmpty && typed.every((text) => text === "")) return;
        for (const input of inputs) input.value = "";
        void props.onSend(typed);
      }}
    >
      {way.fields.map((field) => (
        <label key={field.label} className="dk-field">
          <span className="dk-label">{field.label}</span>
          <input
            className="dk-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            maxLength={8192}
            required={field.isRequired}
            readOnly={isBusy}
          />
        </label>
      ))}
      <button type="submit" className="dk-btn dk-btn-sm dk-btn-primary" disabled={isBusy}>
        {isBusy ? "Checking…" : way.send}
      </button>
      {props.onCancel ? (
        <button
          type="button"
          className="dk-btn dk-btn-sm"
          disabled={isBusy}
          onClick={props.onCancel}
        >
          Cancel
        </button>
      ) : null}
      <p className="dk-connector-facts">{about.join(" ")}</p>
    </form>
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
