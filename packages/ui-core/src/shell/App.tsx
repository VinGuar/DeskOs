import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AuditEntryView,
  type DaemonClient,
  DaemonError,
  type DeliveryModeView,
  type JobAction,
  type JobLogEntryView,
  type JobView,
  type NewJobInput,
  type PanelView,
  type PendingActionView,
  type SandboxProviderView,
  type Vocabulary,
  type WorkspaceSummary,
} from "../api/client.ts";
import type { EventStream, StreamStatus } from "../api/event-stream.ts";
import { filterCommands, type PaletteCommand } from "../palette/palette.ts";
import type { PanelRegistry } from "../panels/registry.ts";
import { type DiffState, isActive, JobReview, jobLabels, QueueView } from "./jobs.tsx";
import { ApprovalsList, AuditTable, CommandPaletteView, PanelGrid } from "./views.tsx";

export type View = "dashboard" | "queue" | "approvals" | "audit";
export type Theme = "system" | "light" | "dark";

export const WORKSPACE_STORAGE_KEY = "deskos.workspace";
export const THEME_STORAGE_KEY = "deskos.theme";
const LIVE_TOPICS = ["approval.*", "pack.*", "automation.*", "job.*"];
const LOG_LIMIT = 500;

interface ReviewState {
  job: JobView;
  log: JobLogEntryView[];
  logTotal: number;
  diff: DiffState;
  modes?: DeliveryModeView[];
}

export interface AppProps {
  client: DaemonClient;
  stream: EventStream | null;
  registry: PanelRegistry;
  /** localStorage, or a stand-in in tests. */
  storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void };
  /** Called with the theme to apply, so the host can set `data-theme` on the root element. */
  applyTheme?: (theme: Theme) => void;
  /** Called when the daemon rejects the token. */
  onUnauthorized?: () => void;
  /** Starting state, for server-side render tests. */
  initial?: Partial<{
    workspaces: WorkspaceSummary[];
    current: string;
    view: View;
    panels: PanelView[];
    pending: PendingActionView[];
    audit: { entries: AuditEntryView[]; total: number };
    paused: boolean;
    paletteOpen: boolean;
    jobs: JobView[];
    providers: SandboxProviderView[];
    vocabulary: Vocabulary;
    review: ReviewState;
    newJobOpen: boolean;
  }>;
}

const VIEW_LABELS: Record<View, string> = {
  dashboard: "Dashboard",
  queue: "Queue",
  approvals: "Approvals",
  audit: "Audit log",
};

export function App(props: AppProps): ReactNode {
  const { client, stream, registry, storage } = props;
  const init = props.initial ?? {};
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[] | null>(init.workspaces ?? null);
  const [current, setCurrent] = useState<string | null>(init.current ?? null);
  const [view, setView] = useState<View>(init.view ?? "dashboard");
  const [panels, setPanels] = useState<PanelView[]>(init.panels ?? []);
  const [pending, setPending] = useState<PendingActionView[]>(init.pending ?? []);
  const [audit, setAudit] = useState(init.audit ?? { entries: [], total: 0 });
  const [auditFilter, setAuditFilter] = useState("");
  const [paused, setPaused] = useState(init.paused ?? false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [palette, setPalette] = useState({
    open: init.paletteOpen ?? false,
    query: "",
    selected: 0,
  });
  const [theme, setTheme] = useState<Theme>(() => readTheme(storage));
  const [streamStatus, setStreamStatus] = useState<StreamStatus>(stream?.status ?? "closed");
  const [jobs, setJobs] = useState<JobView[]>(init.jobs ?? []);
  const [providers, setProviders] = useState<SandboxProviderView[]>(init.providers ?? []);
  const [vocabulary, setVocabulary] = useState<Vocabulary | null>(init.vocabulary ?? null);
  const [defaultTests, setDefaultTests] = useState<string[] | null>(null);
  const [review, setReview] = useState<ReviewState | null>(init.review ?? null);
  const [newJobOpen, setNewJobOpen] = useState(init.newJobOpen ?? false);
  // The open job, read by the live-update handler without resubscribing.
  const openJob = useRef<string | null>(init.review?.job.id ?? null);

  const fail = useCallback(
    (err: unknown) => {
      if (err instanceof DaemonError && err.status === 401) {
        props.onUnauthorized?.();
        setError("The daemon no longer accepts this link. Open the link it printed at startup.");
        return;
      }
      setError(err instanceof DaemonError ? `Request failed (${err.code}).` : "Request failed.");
    },
    [props.onUnauthorized],
  );

  const loadPending = useCallback(
    (ws: string) => client.approvals(ws).then(setPending, fail),
    [client, fail],
  );
  const loadPanels = useCallback(
    (ws: string) => client.panels(ws).then(setPanels, fail),
    [client, fail],
  );
  const loadAudit = useCallback(
    (ws: string, filter: string) =>
      client
        .audit(ws, { limit: 200, ...(validFilter(filter) ? { action: filter } : {}) })
        .then((r) => setAudit({ entries: r.entries, total: r.total }), fail),
    [client, fail],
  );

  const loadJobs = useCallback((ws: string) => client.jobs(ws).then(setJobs, fail), [client, fail]);

  const loadReview = useCallback(
    async (ws: string, id: string) => {
      try {
        const [job, log] = await Promise.all([
          client.job(ws, id),
          client.jobLog(ws, id, LOG_LIMIT),
        ]);
        if (openJob.current !== id) return;
        let diff: DiffState = { status: "none" };
        if (isActive(job.state)) diff = { status: "running" };
        else if (job.sandbox) {
          try {
            const d = await client.jobDiff(ws, id);
            diff = d ? { status: "ready", diff: d } : { status: "none" };
          } catch (err) {
            diff =
              err instanceof DaemonError && err.code === "job_running"
                ? { status: "running" }
                : { status: "error" };
          }
        }
        let modes: DeliveryModeView[] = [];
        if (job.state === "review" && !job.delivery && job.sandbox) {
          modes = await client.jobDeliveryModes(ws, id);
        }
        if (openJob.current !== id) return;
        setReview({ job, log: log.entries, logTotal: log.total, diff, modes });
      } catch (err) {
        fail(err);
      }
    },
    [client, fail],
  );

  const openReview = useCallback(
    (id: string | null) => {
      openJob.current = id;
      setReview(null);
      if (id !== null && current !== null) void loadReview(current, id);
    },
    [current, loadReview],
  );

  // Workspaces and kill switch state on start.
  useEffect(() => {
    client.workspaces().then((list) => {
      setWorkspaces(list);
      const saved = storage?.getItem(WORKSPACE_STORAGE_KEY);
      const pick = list.find((w) => w.id === saved) ?? list[0];
      setCurrent(pick ? pick.id : null);
    }, fail);
    client.automation().then(setPaused, fail);
  }, [client, storage, fail]);

  // Everything scoped to the selected workspace.
  useEffect(() => {
    if (current === null) return;
    storage?.setItem(WORKSPACE_STORAGE_KEY, current);
    setError(null);
    void loadPanels(current);
    void loadPending(current);
    void loadJobs(current);
    void client.sandboxProviders(current).then(setProviders, fail);
    void client.vocabulary(current).then(setVocabulary, fail);
    void client.jobDefaults(current).then((d) => setDefaultTests(d.test_command), fail);
    if (!stream) return;
    return stream.subscribe(current, LIVE_TOPICS, (event) => {
      if (event.topic.startsWith("approval.")) void loadPending(current);
      if (event.topic.startsWith("pack.")) void loadPanels(current);
      if (event.topic.startsWith("automation.")) void client.automation().then(setPaused, fail);
      if (event.topic.startsWith("job.")) {
        void loadJobs(current);
        const id = (event.payload as { job_id?: unknown } | undefined)?.job_id;
        if (openJob.current !== null && id === openJob.current) void loadReview(current, id);
      }
    });
  }, [current, stream, storage, client, fail, loadPanels, loadPending, loadJobs, loadReview]);

  // A review belongs to one workspace; switching closes it.
  const shownWorkspace = useRef(current);
  useEffect(() => {
    if (shownWorkspace.current === current) return;
    shownWorkspace.current = current;
    openJob.current = null;
    setReview(null);
  }, [current]);

  useEffect(() => {
    if (current !== null && view === "audit") void loadAudit(current, auditFilter);
  }, [current, view, auditFilter, loadAudit]);

  useEffect(() => {
    if (!stream) return;
    setStreamStatus(stream.status);
    const stop = stream.watchStatus(setStreamStatus);
    stream.connect();
    return stop;
  }, [stream]);

  useEffect(() => {
    props.applyTheme?.(theme);
  }, [theme, props.applyTheme]);

  const decide = useCallback(
    async (kind: "approve" | "reject", id: string, note: string) => {
      if (current === null) return;
      setBusy(id);
      try {
        const trimmed = note.trim();
        if (kind === "approve") await client.approve(current, id, trimmed || undefined);
        else await client.reject(current, id, trimmed || undefined);
        await loadPending(current);
      } catch (err) {
        fail(err);
        await loadPending(current);
      } finally {
        setBusy(null);
      }
    },
    [client, current, fail, loadPending],
  );

  const createJob = useCallback(
    async (input: NewJobInput) => {
      if (current === null) return;
      setBusy("new-job");
      try {
        const job = await client.createJob(current, input);
        setNewJobOpen(false);
        await loadJobs(current);
        openReview(job.id);
      } catch (err) {
        fail(err);
      } finally {
        setBusy(null);
      }
    },
    [client, current, fail, loadJobs, openReview],
  );

  const actOnJob = useCallback(
    async (id: string, run: (ws: string) => Promise<unknown>) => {
      if (current === null) return;
      setBusy(id);
      try {
        await run(current);
      } catch (err) {
        fail(err);
      } finally {
        setBusy(null);
        await loadJobs(current);
        if (openJob.current === id) await loadReview(current, id);
      }
    },
    [current, fail, loadJobs, loadReview],
  );

  const togglePause = useCallback(async () => {
    try {
      setPaused(await client.setPaused(!paused));
    } catch (err) {
      fail(err);
    }
  }, [client, paused, fail]);

  const chooseTheme = useCallback(
    (t: Theme) => {
      setTheme(t);
      storage?.setItem(THEME_STORAGE_KEY, t);
    },
    [storage],
  );

  const commands = useMemo<PaletteCommand[]>(() => {
    const list: PaletteCommand[] = (Object.keys(VIEW_LABELS) as View[]).map((v) => ({
      id: `view.${v}`,
      title: `Go to ${VIEW_LABELS[v]}`,
      run: () => setView(v),
    }));
    list.push({
      id: "job.new",
      title: `New ${jobLabels(vocabulary).job.singular.toLowerCase()}`,
      keywords: ["job", "agent", "queue"],
      run: () => {
        openReview(null);
        setNewJobOpen(true);
        setView("queue");
      },
    });
    for (const w of workspaces ?? []) {
      list.push({
        id: `workspace.${w.id}`,
        title: `Switch workspace: ${w.name}`,
        keywords: [w.id, w.type],
        run: () => setCurrent(w.id),
      });
    }
    list.push({
      id: "automation.toggle",
      title: paused ? "Resume automation" : "Pause all automation",
      keywords: ["kill switch", "stop"],
      run: togglePause,
    });
    for (const t of ["light", "dark", "system"] as const) {
      list.push({ id: `theme.${t}`, title: `Theme: ${t}`, run: () => chooseTheme(t) });
    }
    return list;
  }, [workspaces, paused, togglePause, chooseTheme, vocabulary, openReview]);

  const shown = useMemo(() => filterCommands(commands, palette.query), [commands, palette.query]);

  // Ctrl+K or Cmd+K opens and closes the palette.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => ({ open: !p.open, query: "", selected: 0 }));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const runCommand = (command: PaletteCommand) => {
    setPalette({ open: false, query: "", selected: 0 });
    void Promise.resolve(command.run()).catch(fail);
  };

  const currentWorkspace = workspaces?.find((w) => w.id === current) ?? null;

  return (
    <div className="dk-app">
      <header className="dk-header">
        <span className="dk-brand">DeskOS</span>
        <label className="dk-switcher">
          <span className="dk-visually-hidden">Workspace</span>
          <select
            aria-label="Workspace"
            value={current ?? ""}
            onChange={(e) => setCurrent(e.target.value)}
            disabled={!workspaces || workspaces.length === 0}
          >
            {(workspaces ?? []).map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
        <nav aria-label="Views" className="dk-nav">
          {(Object.keys(VIEW_LABELS) as View[]).map((v) => (
            <button
              key={v}
              type="button"
              className="dk-tab"
              aria-pressed={view === v}
              onClick={() => {
                if (v === "queue") openReview(null);
                setView(v);
              }}
            >
              {VIEW_LABELS[v]}
              {v === "approvals" && pending.length > 0 ? (
                <span className="dk-badge">
                  {pending.length}
                  <span className="dk-visually-hidden"> waiting</span>
                </span>
              ) : null}
            </button>
          ))}
        </nav>
        <span className={`dk-live dk-live-${streamStatus}`} title={`Live updates: ${streamStatus}`}>
          {streamStatus === "open" ? "Live" : "Offline"}
        </span>
        <button
          type="button"
          className={paused ? "dk-button dk-danger" : "dk-button"}
          aria-pressed={paused}
          onClick={() => void togglePause()}
        >
          {paused ? "Resume automation" : "Pause all automation"}
        </button>
        <button
          type="button"
          className="dk-button"
          onClick={() => setPalette({ open: true, query: "", selected: 0 })}
        >
          Commands <kbd>Ctrl K</kbd>
        </button>
      </header>
      {paused ? (
        <p className="dk-banner" role="status">
          Automation is paused. Acts are blocked and scheduled work is stopped.
        </p>
      ) : null}
      {error ? (
        <p className="dk-error" role="alert">
          {error}
        </p>
      ) : null}
      <main className="dk-main">
        {workspaces !== null && workspaces.length === 0 ? (
          <section className="dk-empty">
            <p>No workspaces yet. Add one to the daemon's config.json and restart it.</p>
          </section>
        ) : currentWorkspace === null ? (
          <p className="dk-muted">Loading…</p>
        ) : view === "dashboard" ? (
          <PanelGrid panels={panels} workspaceId={currentWorkspace.id} registry={registry} />
        ) : view === "queue" && review !== null ? (
          <JobReview
            job={review.job}
            log={review.log}
            logTotal={review.logTotal}
            diff={review.diff}
            labels={jobLabels(vocabulary)}
            busy={busy === review.job.id}
            onBack={() => openReview(null)}
            onAction={(action: JobAction) =>
              void actOnJob(review.job.id, (ws) => client.jobAction(ws, review.job.id, action))
            }
            onRequestChanges={(feedback) =>
              void actOnJob(review.job.id, (ws) =>
                client.requestChanges(ws, review.job.id, feedback),
              )
            }
            modes={review.modes ?? []}
            onApprove={(mode) =>
              void actOnJob(review.job.id, (ws) => client.approveJob(ws, review.job.id, mode))
            }
            onOpenApprovals={() => setView("approvals")}
          />
        ) : view === "queue" ? (
          <QueueView
            jobs={jobs}
            providers={providers}
            defaultTestCommand={defaultTests}
            labels={jobLabels(vocabulary)}
            creating={busy === "new-job"}
            newJobOpen={newJobOpen}
            onNewJobToggle={setNewJobOpen}
            onCreate={(input) => void createJob(input)}
            onOpen={openReview}
          />
        ) : view === "approvals" ? (
          <ApprovalsList
            pending={pending}
            busy={busy}
            onApprove={(id, note) => void decide("approve", id, note)}
            onReject={(id, note) => void decide("reject", id, note)}
          />
        ) : (
          <AuditTable
            entries={audit.entries}
            total={audit.total}
            filter={auditFilter}
            onFilter={setAuditFilter}
          />
        )}
      </main>
      {palette.open ? (
        <CommandPaletteView
          query={palette.query}
          commands={shown}
          selected={Math.min(palette.selected, Math.max(shown.length - 1, 0))}
          onQuery={(query) => setPalette({ open: true, query, selected: 0 })}
          onMove={(delta) =>
            setPalette((p) => ({
              ...p,
              selected: Math.max(0, Math.min(shown.length - 1, p.selected + delta)),
            }))
          }
          onRun={runCommand}
          onClose={() => setPalette({ open: false, query: "", selected: 0 })}
        />
      ) : null}
    </div>
  );
}

function readTheme(storage: AppProps["storage"]): Theme {
  const t = storage?.getItem(THEME_STORAGE_KEY);
  return t === "light" || t === "dark" ? t : "system";
}

/** Same rule the daemon applies, so a half-typed filter does not cause 400s. */
export function validFilter(filter: string): boolean {
  return /^[a-z0-9][a-z0-9_.-]*(\.\*)?$/.test(filter);
}
