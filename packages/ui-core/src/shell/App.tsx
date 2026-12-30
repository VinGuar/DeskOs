import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AuditEntryView,
  type ChatSourceRefView,
  type DaemonClient,
  DaemonError,
  type DeliveryModeView,
  type JobAction,
  type JobLogEntryView,
  type JobView,
  jobLogEntrySchema,
  type NoteView,
  type PanelView,
  type PendingActionView,
  type SyncedItemView,
  type UnsentActionView,
  type Vocabulary,
  type WorkspaceSummary,
} from "../api/client.ts";
import type { EventStream, StreamStatus } from "../api/event-stream.ts";
import { filterCommands, type PaletteCommand } from "../palette/palette.ts";
import type { PanelRegistry } from "../panels/registry.ts";
import {
  ChatPanel,
  type ChatState,
  chatErrorText,
  chatLabels,
  ItemSourceView,
  NoteSourceView,
  useChat,
} from "./chat.tsx";
import {
  type ConnectorsState,
  ConnectorsView,
  needsConnecting,
  useConnectors,
} from "./connectors.tsx";
import { HomeView } from "./home.tsx";
import { Icon } from "./icons.tsx";
import { isActive, needsOwner } from "./job-state.ts";
import { type DiffState, JobPage, JobsView, jobLabels } from "./jobs.tsx";
import {
  comboLabel,
  deskosViews,
  ModeBanner,
  ModeEditor,
  type ModesState,
  ModesView,
  modeName,
  useModes,
} from "./modes.tsx";
import { type PastesState, PastesView, usePastes } from "./pastes.tsx";
import { type NavItem, type NavView, Sidebar, type Theme } from "./sidebar.tsx";
import { pressing, type TriageState, TriageView, useTriage } from "./triage.tsx";
import { EmptyState } from "./ui.tsx";
import { ApprovalsList, AuditTable, CommandPaletteView } from "./views.tsx";
import {
  BriefPage,
  isFinished,
  matchingMode,
  useWork,
  type WorkState,
  WorkView,
  workLabels,
} from "./work.tsx";

export type { NavView, Theme } from "./sidebar.tsx";

/** `source`: a note or work item opened from Ask. */
/** What the source view shows: a note, a connector's item, or why neither opened. */
interface SourceState {
  note: NoteView | null;
  item: SyncedItemView | null;
  error: string | null;
}
const NO_SOURCE: SourceState = { note: null, item: null, error: null };

export type View = NavView | "source";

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
    unsent: UnsentActionView[];
    audit: { entries: AuditEntryView[]; total: number };
    paused: boolean;
    paletteOpen: boolean;
    jobs: JobView[];
    vocabulary: Vocabulary;
    review: ReviewState;
    chat: Partial<ChatState>;
    chatPanelOpen: boolean;
    modes: Partial<ModesState>;
    pastes: Partial<PastesState>;
    connectors: Partial<ConnectorsState>;
    work: Partial<WorkState>;
    triage: Partial<TriageState>;
  }>;
}

export function App(props: AppProps): ReactNode {
  const { client, stream, registry, storage } = props;
  const init = props.initial ?? {};
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[] | null>(init.workspaces ?? null);
  const [current, setCurrent] = useState<string | null>(init.current ?? null);
  const [view, setView] = useState<View>(init.view ?? "home");
  const [panels, setPanels] = useState<PanelView[]>(init.panels ?? []);
  const [pending, setPending] = useState<PendingActionView[]>(init.pending ?? []);
  const [unsent, setUnsent] = useState<UnsentActionView[]>(init.unsent ?? []);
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
  const [vocabulary, setVocabulary] = useState<Vocabulary | null>(init.vocabulary ?? null);
  const [review, setReview] = useState<ReviewState | null>(init.review ?? null);
  // The open job, read by the live-update handler without resubscribing.
  const openJob = useRef<string | null>(init.review?.job.id ?? null);
  const [chatPanelOpen, setChatPanelOpen] = useState(init.chatPanelOpen ?? false);
  const [source, setSource] = useState<SourceState>(NO_SOURCE);
  const sourceBack = useRef<View>("home");
  const composer = useRef<HTMLTextAreaElement | null>(null);
  const homeComposer = useRef<HTMLTextAreaElement | null>(null);
  const [focusHome, setFocusHome] = useState(0);
  const focusBeforePanel = useRef<HTMLElement | null>(null);
  const panelOpenRef = useRef(chatPanelOpen);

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

  const chat = useChat({
    client,
    stream,
    workspaceId: current,
    onUnauthorized: fail,
    ...(init.chat ? { initial: init.chat } : {}),
  });

  const modes = useModes({
    client,
    stream,
    workspaceId: current,
    onUnauthorized: fail,
    ...(init.modes ? { initial: init.modes } : {}),
  });

  const pastes = usePastes({
    client,
    workspaceId: current,
    onUnauthorized: fail,
    ...(init.pastes ? { initial: init.pastes } : {}),
  });

  const connectors = useConnectors({
    client,
    stream,
    workspaceId: current,
    paused,
    onUnauthorized: fail,
    ...(init.connectors ? { initial: init.connectors } : {}),
  });

  const work = useWork({
    client,
    stream,
    workspaceId: current,
    onUnauthorized: fail,
    ...(init.work ? { initial: init.work } : {}),
  });

  const triage = useTriage({
    client,
    stream,
    workspaceId: current,
    onUnauthorized: fail,
    ...(init.triage ? { initial: init.triage } : {}),
  });

  const loadPending = useCallback(
    (ws: string) =>
      client.approvals(ws).then((r) => {
        setPending(r.pending);
        setUnsent(r.unsent);
      }, fail),
    [client, fail],
  );
  const loadPanels = useCallback(
    (ws: string) => client.panels(ws).then(setPanels, fail),
    [client, fail],
  );
  const loadAudit = useCallback(
    (ws: string, filter: string) =>
      client
        .audit(ws, { limit: 200, ...(validFilter(filter) ? { action: filter } : { syncs: false }) })
        .then((r) => setAudit({ entries: r.entries, total: r.total }), fail),
    [client, fail],
  );

  const loadJobs = useCallback((ws: string) => client.jobs(ws).then(setJobs, fail), [client, fail]);

  // A started job's card in the conversation shows where it stands now.
  const jobState = useCallback(
    (id: string) => jobs.find((x) => x.id === id)?.state ?? null,
    [jobs],
  );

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

  const toggleChatPanel = useCallback((open?: boolean) => {
    const was = panelOpenRef.current;
    const next = open ?? !was;
    if (next === was) return;
    if (next) {
      focusBeforePanel.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    } else {
      // Focus goes back where it was before the panel opened.
      const back = focusBeforePanel.current;
      queueMicrotask(() => {
        if (back?.isConnected) back.focus();
      });
    }
    panelOpenRef.current = next;
    setChatPanelOpen(next);
  }, []);

  const goTo = useCallback(
    (v: NavView) => {
      if (v === "jobs") openReview(null);
      // Time alone moves things too: a date comes near and nothing tells.
      if (v === "triage") triage.refresh();
      if (v === "work") {
        work.open(null);
        work.refresh();
      }
      if (v === "pastes") pastes.refresh();
      if (v === "connectors") connectors.refresh();
      // A connector may have been signed in since the list was loaded.
      if (v === "approvals" && current !== null) void loadPending(current);
      setView(v);
    },
    [
      openReview,
      triage.refresh,
      work.open,
      work.refresh,
      pastes.refresh,
      connectors.refresh,
      current,
      loadPending,
    ],
  );

  const openJobPage = useCallback(
    (id: string) => {
      openReview(id);
      setView("jobs");
    },
    [openReview],
  );

  const openBrief = useCallback(
    (id: string) => {
      work.open(id);
      setView("work");
    },
    [work.open],
  );

  /** Home with a conversation (or a new one), its box ready to type in. */
  const openChat = useCallback(
    (id: string | null) => {
      toggleChatPanel(false);
      chat.select(id);
      setView("home");
      setFocusHome((n) => n + 1);
    },
    [chat.select, toggleChatPanel],
  );

  // Where an Ask citation or an accepted proposal leads (F13 AC1).
  const openTarget = useCallback(
    async (target: { view: string; id: string }) => {
      if (current === null) return;
      if (target.view === "job") {
        openJobPage(target.id);
        return;
      }
      if (target.view === "approvals") {
        setView("approvals");
        return;
      }
      if (target.view !== "note" && target.view !== "work-item" && target.view !== "item") {
        setError("That source cannot be opened here.");
        return;
      }
      setView((v) => {
        if (v !== "source") sourceBack.current = v;
        return "source";
      });
      setSource(NO_SOURCE);
      try {
        if (target.view === "item") {
          const item = await client.chatItem(current, target.id);
          setSource({ ...NO_SOURCE, item });
          return;
        }
        const note = await client.note(
          current,
          target.view === "note" ? { path: target.id } : { id: target.id },
        );
        setSource({ ...NO_SOURCE, note });
      } catch (err) {
        setSource({ ...NO_SOURCE, error: chatErrorText(err) });
      }
    },
    [client, current, openJobPage],
  );

  const openSource = useCallback(
    async (src: ChatSourceRefView) => {
      if (current === null) return;
      try {
        const target = await client.chatSource(current, src.kind, src.id);
        await openTarget({ view: target.view, id: target.id });
      } catch (err) {
        setView((v) => {
          if (v !== "source") sourceBack.current = v;
          return "source";
        });
        setSource({ ...NO_SOURCE, error: chatErrorText(err) });
      }
    },
    [client, current, openTarget],
  );

  // The panel's question box takes focus when it opens.
  useEffect(() => {
    if (chatPanelOpen) composer.current?.focus();
  }, [chatPanelOpen]);

  // A new or picked chat: its box takes focus once Home shows it.
  useEffect(() => {
    if (focusHome > 0) homeComposer.current?.focus();
  }, [focusHome]);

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
    void client.vocabulary(current).then(setVocabulary, fail);
    if (!stream) return;
    return stream.subscribe(current, LIVE_TOPICS, (event) => {
      if (event.topic.startsWith("approval.")) void loadPending(current);
      if (event.topic.startsWith("pack.")) void loadPanels(current);
      if (event.topic.startsWith("automation.")) {
        void client.automation().then(setPaused, fail);
        // What can be sent depends on it.
        void loadPending(current);
      }
      if (event.topic === "job.log") {
        // The open job's transcript follows along; nothing else reloads per entry.
        const p = event.payload as { job_id?: unknown; entry?: unknown } | undefined;
        const entry = jobLogEntrySchema.safeParse(p?.entry);
        if (!entry.success || openJob.current === null || p?.job_id !== openJob.current) return;
        const id = p.job_id;
        setReview((r) =>
          r && r.job.id === id
            ? { ...r, log: [...r.log, entry.data].slice(-LOG_LIMIT), logTotal: r.logTotal + 1 }
            : r,
        );
        return;
      }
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
    setView((v) => (v === "source" ? "home" : v));
  }, [current]);

  useEffect(() => {
    if (current !== null && view === "audit") void loadAudit(current, auditFilter);
  }, [current, view, auditFilter, loadAudit]);

  // A result seen on the Modes view is done with once the owner leaves it.
  const lastView = useRef(view);
  useEffect(() => {
    if (lastView.current === "modes" && view !== "modes") modes.dismiss();
    lastView.current = view;
  }, [view, modes.dismiss]);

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
        // The request itself says why it cannot be sent.
        if (!(err instanceof DaemonError && err.code === "blocked")) fail(err);
        await loadPending(current);
      } finally {
        setBusy(null);
      }
    },
    [client, current, fail, loadPending],
  );

  const dismissUnsent = useCallback(
    async (id: string) => {
      if (current === null) return;
      setBusy(id);
      try {
        await client.dismissUnsent(current, id);
      } catch (err) {
        // Already gone, for example dismissed in another window.
        if (!(err instanceof DaemonError && err.code === "unknown_unsent")) fail(err);
      }
      await loadPending(current);
      setBusy(null);
    },
    [client, current, fail, loadPending],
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

  const labels = jobLabels(vocabulary);
  const askLabels = chatLabels(vocabulary);
  const itemLabels = workLabels(vocabulary);
  const waitingJobs = jobs.filter((j) => needsOwner(j.state)).length;
  // Only where it is set up, or open: most workspaces never need it.
  const hasPastes =
    view === "pastes" || (pastes.state.places ?? []).length > 0 || pastes.state.problems.length > 0;
  const nav: NavItem[] = [
    { id: "home", label: "Home", icon: "home" },
    {
      id: "triage",
      label: "Triage",
      icon: "list",
      count: pressing(triage.state.items),
      countLabel: "waiting for you",
    },
    { id: "work", label: itemLabels.plural, icon: "task" },
    {
      id: "jobs",
      label: labels.job.plural,
      icon: "jobs",
      count: waitingJobs,
      countLabel: "need you",
    },
    {
      id: "approvals",
      label: "Approvals",
      icon: "inbox",
      count: pending.length + unsent.length,
      countLabel: "waiting",
    },
    { id: "modes", label: "Modes", icon: "layout" },
    ...(hasPastes ? [{ id: "pastes", label: "Pastes", icon: "file" } as const] : []),
    {
      id: "connectors",
      label: "Connectors",
      icon: "plug",
      count: (connectors.state.connectors ?? []).filter(needsConnecting).length,
      countLabel: "not connected",
    },
    { id: "audit", label: "Audit log", icon: "log" },
  ];
  const jobsWord = labels.job.plural;
  const { singular: itemWord, plural: itemsWord } = itemLabels;

  const commands = useMemo<PaletteCommand[]>(() => {
    const views: [NavView, string][] = [
      ["home", "Home"],
      ["triage", "Triage"],
      ["work", itemsWord],
      ["jobs", jobsWord],
      ["approvals", "Approvals"],
      ["modes", "Modes"],
      ["connectors", "Connectors"],
      ["audit", "Audit log"],
    ];
    const list: PaletteCommand[] = [
      {
        id: "chat.new",
        title: "New chat",
        keywords: ["conversation", "ask", "question"],
        run: () => openChat(null),
      },
    ];
    for (const [id, title] of views) {
      list.push({ id: `view.${id}`, title: `Go to ${title}`, run: () => goTo(id) });
    }
    list.push({
      id: "chat.panel",
      title: "Ask",
      hint: "Ctrl J",
      keywords: ["chat", "question", "panel"],
      run: () => toggleChatPanel(true),
    });
    // Always listed, unlike the sidebar's item: without a place to paste, the view says how to add one.
    list.push({
      id: "view.pastes",
      title: "Paste email or chat",
      keywords: ["pastes", "message", "import"],
      run: () => goTo("pastes"),
    });
    const platform = modes.state.desk?.platform ?? "";
    for (const { mode } of modes.state.modes ?? []) {
      list.push({
        id: `mode.${mode.id}`,
        title: `Mode: ${modeName(mode)}`,
        ...(mode.hotkey ? { hint: comboLabel(mode.hotkey, platform) } : {}),
        keywords: ["mode", "layout", "desk", mode.id],
        run: () => modes.activate(mode.id),
      });
    }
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
      title: paused ? "Resume automation" : "Pause automation",
      keywords: ["kill switch", "stop"],
      run: togglePause,
    });
    for (const t of ["light", "dark", "system"] as const) {
      list.push({ id: `theme.${t}`, title: `Theme: ${t}`, run: () => chooseTheme(t) });
    }
    // Last, so a long list does not push the rest out of sight.
    for (const item of work.state.items ?? []) {
      if (isFinished(item)) continue;
      list.push({
        id: `work.${item.id}`,
        title: `${itemWord}: ${item.title}`,
        keywords: ["where i left off", "brief", "resume"],
        run: () => openBrief(item.id),
      });
      const mode = matchingMode(item, modes.state.modes);
      if (!mode) continue;
      list.push({
        id: `work.restore.${item.id}`,
        title: `Restore: ${item.title}`,
        hint: modeName(mode),
        keywords: ["where i left off", "resume", "mode", "desk"],
        run: () => {
          openBrief(item.id);
          return modes.activate(mode.id);
        },
      });
    }
    return list;
  }, [
    workspaces,
    paused,
    togglePause,
    chooseTheme,
    toggleChatPanel,
    openChat,
    goTo,
    openBrief,
    itemWord,
    itemsWord,
    work.state.items,
    jobsWord,
    modes.state.modes,
    modes.state.desk,
    modes.activate,
  ]);

  const shown = useMemo(() => {
    const found = filterCommands(commands, palette.query);
    const question = palette.query.trim();
    if (question.length === 0) return found;
    // Ask with what was typed (SPEC 6): a new conversation in the panel.
    found.push({
      id: "chat.ask",
      title: `Ask: ${question.length > 60 ? `${question.slice(0, 57)}...` : question}`,
      run: () => {
        toggleChatPanel(true);
        chat.select(null);
        void chat.ask(question);
      },
    });
    return found;
  }, [commands, palette.query, toggleChatPanel, chat.select, chat.ask]);

  // Ctrl+K or Cmd+K opens and closes the palette. Ctrl+J or Cmd+J the chat panel.
  // Escape closes the panel when the palette is not open (F13 AC6).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && key === "k") {
        e.preventDefault();
        setPalette((p) => ({ open: !p.open, query: "", selected: 0 }));
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && key === "j") {
        e.preventDefault();
        if (!palette.open) toggleChatPanel();
      } else if (e.key === "Escape" && chatPanelOpen && !palette.open && !e.defaultPrevented) {
        e.preventDefault();
        toggleChatPanel(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [chatPanelOpen, palette.open, toggleChatPanel]);

  const runCommand = (command: PaletteCommand) => {
    setPalette({ open: false, query: "", selected: 0 });
    void Promise.resolve(command.run()).catch(fail);
  };

  const currentWorkspace = workspaces?.find((w) => w.id === current) ?? null;

  let content: ReactNode;
  if (workspaces !== null && workspaces.length === 0) {
    content = (
      <div className="dk-page">
        <EmptyState icon="folder" title="No workspaces yet">
          Add one to the daemon's config.json and restart it.
        </EmptyState>
      </div>
    );
  } else if (currentWorkspace === null) {
    content = <p className="dk-loading">Loading…</p>;
  } else if (view === "home") {
    content = (
      <HomeView
        chat={chat}
        labels={askLabels}
        jobLabels={labels}
        jobs={jobs}
        panels={panels}
        workspaceId={currentWorkspace.id}
        registry={registry}
        composerRef={homeComposer}
        jobState={jobState}
        onOpenJob={openJobPage}
        onOpenJobs={() => goTo("jobs")}
        onOpenSource={(src) => void openSource(src)}
        onOpenResult={(r) => void openTarget({ view: r.view, id: r.ref })}
      />
    );
  } else if (view === "jobs" && review !== null) {
    content = (
      <JobPage
        key={review.job.id}
        job={review.job}
        log={review.log}
        logTotal={review.logTotal}
        diff={review.diff}
        labels={labels}
        busy={busy === review.job.id}
        onBack={() => openReview(null)}
        onAction={(action: JobAction) =>
          void actOnJob(review.job.id, (ws) => client.jobAction(ws, review.job.id, action))
        }
        onMessage={(text) =>
          void actOnJob(review.job.id, (ws) => client.sayToJob(ws, review.job.id, text))
        }
        modes={review.modes ?? []}
        onApprove={(mode) =>
          void actOnJob(review.job.id, (ws) => client.approveJob(ws, review.job.id, mode))
        }
        onOpenApprovals={() => setView("approvals")}
      />
    );
  } else if (view === "jobs") {
    content =
      openJob.current !== null ? (
        <p className="dk-loading">Loading…</p>
      ) : (
        <JobsView jobs={jobs} labels={labels} onOpen={openJobPage} onHome={() => openChat(null)} />
      );
  } else if (view === "triage") {
    content = (
      <TriageView
        state={triage.state}
        actions={triage}
        ai={chat.state.status}
        keys={!palette.open}
        onOpen={(id) => void openTarget({ view: "item", id })}
        onOpenApprovals={() => goTo("approvals")}
      />
    );
  } else if (view === "work") {
    content =
      work.state.openId !== null ? (
        <BriefPage
          key={work.state.openId}
          brief={work.state.brief}
          error={work.state.briefError}
          labels={itemLabels}
          restore={{
            modes: modes.state.modes,
            saving: work.state.savingMode,
            isOpening: modes.state.busy?.startsWith("open:") ?? false,
            onChoose: work.chooseMode,
            onRestore: (id) => void modes.activate(id),
          }}
          summary={{
            ai: chat.state.status,
            run: work.state.summaryRun,
            isAsked: work.state.summaryAsked,
            error: work.state.summaryError,
            onStart: work.summarize,
            onStop: work.stopSummary,
          }}
          onBack={() => work.open(null)}
          onOpenSource={(src) => void openSource(src)}
        />
      ) : (
        <WorkView state={work.state} labels={itemLabels} onOpen={openBrief} />
      );
  } else if (view === "source") {
    content = source.item ? (
      <ItemSourceView item={source.item} onBack={() => setView(sourceBack.current)} />
    ) : (
      <NoteSourceView
        note={source.note}
        error={source.error}
        onBack={() => setView(sourceBack.current)}
      />
    );
  } else if (view === "modes") {
    content = modes.state.editor ? (
      <ModeEditor
        editor={modes.state.editor}
        desk={modes.state.desk}
        busy={modes.state.busy === "save"}
        views={deskosViews(jobsWord)}
        onChange={modes.change}
        onSave={() => void modes.save()}
        onCancel={modes.cancel}
      />
    ) : (
      <ModesView
        modes={modes.state.modes}
        desk={modes.state.desk}
        views={deskosViews(jobsWord)}
        error={modes.state.error}
        notice={modes.state.notice}
        busy={modes.state.busy}
        nameOf={modes.nameOf}
        onActivate={(id) => void modes.activate(id)}
        onNew={modes.startNew}
        onCapture={() => void modes.capture()}
        onEdit={modes.startEdit}
        onCopy={modes.startCopy}
        onDelete={(id) => void modes.remove(id)}
        onDismiss={modes.dismiss}
      />
    );
  } else if (view === "pastes") {
    content = (
      <PastesView
        state={pastes.state}
        onPick={pastes.pick}
        onChange={pastes.change}
        onSave={() => void pastes.save()}
        onDelete={(id) => void pastes.remove(id)}
      />
    );
  } else if (view === "connectors") {
    content = <ConnectorsView state={connectors.state} paused={paused} actions={connectors} />;
  } else if (view === "approvals") {
    content = (
      <ApprovalsList
        pending={pending}
        unsent={unsent}
        busy={busy}
        onDismiss={(id) => void dismissUnsent(id)}
        onApprove={(id, note) => void decide("approve", id, note)}
        onReject={(id, note) => void decide("reject", id, note)}
      />
    );
  } else {
    content = (
      <AuditTable
        entries={audit.entries}
        total={audit.total}
        filter={auditFilter}
        onFilter={setAuditFilter}
      />
    );
  }

  return (
    <div className="dk-app">
      <Sidebar
        workspaces={workspaces}
        current={current}
        onWorkspace={setCurrent}
        nav={nav}
        active={view === "source" ? null : view}
        onView={goTo}
        chats={chat.state.conversations}
        openChat={view === "home" ? chat.state.openId : null}
        onOpenChat={(id) => openChat(id)}
        onNewChat={() => openChat(null)}
        onDeleteChat={(id) => void chat.remove(id)}
        askOpen={chatPanelOpen}
        onAsk={() => toggleChatPanel()}
        onCommands={() => setPalette({ open: true, query: "", selected: 0 })}
        paused={paused}
        onTogglePause={() => void togglePause()}
        streamStatus={streamStatus}
        theme={theme}
        onTheme={chooseTheme}
      />
      <div className="dk-content">
        {paused ? (
          <p className="dk-banner" data-tone="warn" role="status">
            <Icon name="pause" />
            <span>Automation is paused. Acts are blocked and scheduled work is stopped.</span>
            <button type="button" className="dk-btn dk-btn-sm" onClick={() => void togglePause()}>
              Resume
            </button>
          </p>
        ) : null}
        {view !== "modes" && modes.state.notice ? (
          <ModeBanner
            notice={modes.state.notice}
            nameOf={modes.nameOf}
            onDetails={() => goTo("modes")}
            onDismiss={modes.dismiss}
          />
        ) : null}
        {error ? (
          <p className="dk-banner" data-tone="danger" role="alert">
            <Icon name="alert" />
            <span>{error}</span>
            <button
              type="button"
              className="dk-btn dk-btn-ghost dk-btn-sm dk-btn-icon"
              aria-label="Dismiss"
              title="Dismiss"
              onClick={() => setError(null)}
            >
              <Icon name="close" />
            </button>
          </p>
        ) : null}
        <main className="dk-main" data-layout={view === "home" ? "fill" : undefined}>
          {content}
        </main>
      </div>
      {chatPanelOpen && currentWorkspace !== null ? (
        <ChatPanel
          chat={chat}
          labels={askLabels}
          composerRef={composer}
          onOpenSource={(src) => void openSource(src)}
          onOpenResult={(r) => void openTarget({ view: r.view, id: r.ref })}
          jobState={jobState}
          onClose={() => toggleChatPanel(false)}
          onOpenView={() => openChat(chat.state.openId)}
        />
      ) : null}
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
