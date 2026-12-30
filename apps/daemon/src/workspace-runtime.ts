import { existsSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  holdsPastes,
  type PasteConnector,
  type PasteInput,
  type PasteSummary,
} from "@deskos/connector-paste";
import {
  type AgentRunner,
  AiDisabledError,
  type Approval,
  ApprovalGate,
  type ApprovalInbox,
  type AuditActor,
  AuditLog,
  BriefSummarizer,
  ChatEngine,
  type ChatModel,
  ClaudeCodeChatModel,
  ClaudeCodeRunner,
  type Clock,
  CONNECTOR_ID_PATTERN,
  ConnectorHost,
  type ConnectorInfo,
  ConnectorSync,
  ConversationStore,
  CorruptSecretsError,
  chatContextSourcePoint,
  connectedItems,
  contextProviderPoint,
  DEFAULT_CHAT_MODEL,
  type EventBus,
  EventsContextProvider,
  JobManager,
  JobRepository,
  JobsContextProvider,
  JobsContextSource,
  type Keychain,
  loadIndex,
  MAX_MODES,
  type MarkRequest,
  type MarkResult,
  ModeStore,
  modeSchema,
  type NoteIndex,
  NoteRepository,
  NoteSchemaRegistry,
  NotesContextSource,
  type PackCatalog,
  PackHost,
  type PendingAction,
  ProposalNotPossibleError,
  packDisabledTopic,
  packEnabledTopic,
  packFeaturesChangedTopic,
  type Rejection,
  registerCoreNoteTypes,
  type SandboxProvider,
  Scheduler,
  ScratchSandboxProvider,
  SecretStore,
  SecretsLockedError,
  SnapshotEngine,
  SuggestionRuns,
  SummaryRuns,
  SyncedContextSource,
  SyncedItemStore,
  type SyncState,
  sandboxProviderPoint,
  saveIndexSnapshot,
  TerminalHistory,
  ThreadsContextProvider,
  TriageList,
  TriageMarks,
  TriageReplies,
  type TriageReplyRequest,
  TriageSuggester,
  triageChangedTopic,
  triageSignalPoint,
  UnsentStore,
  Vault,
  VaultWatcher,
  WorkItemsContextSource,
  WorkspaceProposalActions,
  workItemChangedTopic,
  workItemSchema,
} from "@deskos/core";
import { z } from "zod";
import {
  builtInConnectors,
  type ConnectorAuth,
  type ConnectorProblem,
  type ConnectorProviders,
  type ConnectorServer,
  connectorEntrySchema,
  secretKey,
  secretSlot,
  setUpConnector,
} from "./connectors.ts";
import { JobPullRequests, pullTargets } from "./pull-requests.ts";
import { SignIns } from "./sign-ins.ts";
import { SyncSchedule } from "./sync-schedule.ts";

export const WORKSPACE_TYPES = [
  "employer",
  "side-project",
  "freelance",
  "personal",
  "school",
] as const;

/** Program and arguments, never a shell string. The program name cannot be empty. */
export const commandSchema = z
  .array(z.string().max(4096))
  .min(1)
  .max(64)
  .refine((argv) => (argv[0] ?? "").length > 0, "program name is empty");

export const workspaceConfigSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  name: z.string().min(1).max(80),
  type: z.enum(WORKSPACE_TYPES),
  /** Absolute path of the workspace folder (the vault). */
  path: z.string().min(1),
  /** Packs to enable, in order. */
  packs: z.array(z.string()).default([]),
  /** Where data comes from (SPEC 4.7). Tokens are never in here: RUNBOOK "Connectors". */
  connectors: z
    .array(connectorEntrySchema)
    .max(50)
    .default([])
    .refine((cs) => new Set(cs.map((c) => c.id)).size === cs.length, {
      message: "connector ids must be unique",
    }),
  /** How long what connectors bring in is kept whole (SPEC 9.8). */
  retention: z
    .object({
      /**
       * Days after which what somebody wrote (a body, a text, a description)
       * is deleted from synced items; the rest of each item stays. Default 90.
       */
      raw_days: z.number().int().min(30).max(3650).optional(),
    })
    .strict()
    .default({}),
  /** The last commands run in the workspace folder (F3), kept on this machine only. */
  terminal: z
    .object({
      /** Off unless the owner turns it on. Turning it off again deletes what was kept. */
      capture: z.boolean().optional(),
      /** Days after which a command and what it printed are deleted. Default 7. */
      keep_days: z.number().int().min(1).max(30).optional(),
    })
    .strict()
    .default({}),
  /** "Where I left off" (F3). */
  context: z
    .object({
      /** A change shows in a work item's snapshot within this many seconds. Default 30. */
      update_within_seconds: z.number().int().min(20).max(3600).optional(),
    })
    .strict()
    .default({}),
  jobs: z
    .object({
      /** Run in each job's sandbox after a successful agent run, unless the job names its own. */
      test_command: commandSchema.optional(),
      test_timeout_ms: z
        .number()
        .int()
        .positive()
        .max(24 * 60 * 60 * 1000)
        .optional(),
      /**
       * Where jobs started from the assistant run. Unset: a pack's sandbox on
       * the workspace folder when it is a repository, else a scratch folder.
       */
      default_provider: z.string().min(1).max(100).optional(),
      default_target: z.string().min(1).max(1000).optional(),
    })
    .strict()
    .default({}),
  ai: z
    .object({
      /**
       * Whether this workspace's content may be sent to a model (SPEC 9.8).
       * Unset: off for employer workspaces, on for the rest (SPEC 12).
       */
      enabled: z.boolean().optional(),
      /** Model name or alias for Ask. Default: the fast, cheaper one. */
      chat_model: z.string().trim().min(1).max(100).optional(),
      chat_timeout_ms: z
        .number()
        .int()
        .positive()
        .max(30 * 60 * 1000)
        .optional(),
    })
    .strict()
    .default({}),
  /**
   * Modes from config (SPEC 4.7). Read-only in the UI; modes made there are
   * saved in `.deskos/modes.json`.
   */
  modes: z
    .array(modeSchema)
    .max(MAX_MODES)
    .default([])
    .refine((ms) => new Set(ms.map((m) => m.id)).size === ms.length, {
      message: "mode ids must be unique",
    }),
});
export type WorkspaceConfig = z.output<typeof workspaceConfigSchema>;
export type WorkspaceConfigInput = z.input<typeof workspaceConfigSchema>;

/** Extension id of the sandbox provider core ships (an empty folder per job). */
export const SCRATCH_PROVIDER_ID = "core.scratch";

/** Approving now would send nothing, for a reason the owner can read. */
export class ApprovalBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalBlockedError";
  }
}

export interface ConnectorStored {
  /** Something that connects it, or a part of that. */
  readonly has_secret: boolean;
  /** Null: it takes no client secret. */
  readonly has_client_secret: boolean | null;
  /** The values its server needs. Null: it connects another way. */
  readonly values: readonly { name: string; is_set: boolean }[] | null;
}

export interface SyncStatus {
  /** Null: it is not read by itself. */
  readonly every_minutes: number | null;
  readonly next_at: string | null;
  readonly running: boolean;
  readonly last_ok_at: string | null;
  /** The source had more when the last sync ended. */
  readonly more: boolean;
  readonly error: SyncState["error"];
  /** How many items are stored. */
  readonly items: number;
}

/** The one human who decides approvals on a local install. */
export const OWNER: AuditActor = Object.freeze({ type: "user", id: "owner" });
const SYSTEM: AuditActor = Object.freeze({ type: "system", id: "workspace" });
/** SPEC 9.8: what connectors brought in is kept whole this long, unless the config says otherwise. */
const DEFAULT_RAW_DAYS = 90;
/** F3 AC1. */
const DEFAULT_UPDATE_WITHIN_SECONDS = 30;
/** Of that, what a polling provider may take to notice a change (15 s), and the gathering itself. */
const NOTICE_AND_GATHER_SECONDS = 20;

export interface WorkspaceRuntimeOptions {
  config: WorkspaceConfigInput;
  catalog: PackCatalog;
  keychain: Keychain;
  bus: EventBus;
  clock?: Clock;
  /** Runs agents for jobs. Default: the Claude Code CLI on PATH. */
  agentRunner?: AgentRunner;
  /** Answers Ask questions. Default: the Claude Code CLI on PATH, no tools. */
  chatModel?: ChatModel;
  /** Connectors the config may name. Default: the ones DeskOS ships. */
  connectorProviders?: ConnectorProviders;
  /**
   * Whether a connector other than this one holds a sign-in with this grant,
   * over all workspaces. Only the answer crosses workspaces. Default: looks
   * in this workspace only.
   */
  othersHold?: (grant: string, connectorId: string) => Promise<boolean>;
  /** Default true. False: connectors are read only when something asks. */
  syncConnectors?: boolean;
  /** Open with the kill switch on: no job starts until resume. */
  paused?: boolean;
  onError?: (err: unknown) => void;
}

/**
 * One workspace's core parts, wired together and scoped to it. Holds the
 * approval inbox; only the daemon's authenticated routes reach it.
 */
export class WorkspaceRuntime {
  readonly config: Readonly<WorkspaceConfig>;
  readonly audit: AuditLog;
  readonly approvals: ApprovalGate;
  /** Approved replies that did not clearly go through. */
  readonly unsent: UnsentStore;
  readonly scheduler: Scheduler;
  readonly secrets: SecretStore;
  readonly connectors: ConnectorHost;
  readonly signIns: SignIns;
  /** What connectors brought in. Untrusted third-party content (SPEC 9.4). */
  readonly synced: SyncedItemStore;
  /** Ask's view of `synced`; also opens an item a citation names. */
  readonly syncedSource: SyncedContextSource;
  /** What in `synced` waits on the owner (F4). */
  readonly triage: TriageList;
  /** What a model suggests for items of `triage`, when the owner asks (F4 AC3). */
  readonly suggestions: SuggestionRuns;
  /** The owner's replies to items of `triage`: into the inbox, sent once approved. */
  readonly replies: TriageReplies;
  /** Where each connector's sync stands. */
  readonly sync: ConnectorSync;
  /** What the owner does to connect each one, by id. */
  readonly connectorAuth: ReadonlyMap<string, ConnectorAuth>;
  /** The ones the owner pastes into, by id. */
  readonly pastes: ReadonlyMap<string, PasteConnector>;
  /** The programs connectors run, by id. */
  readonly servers: ReadonlyMap<string, ConnectorServer>;
  /** Connectors in the config that are off because they could not be set up. */
  readonly connectorProblems: readonly ConnectorProblem[];
  /** Commands the owner ran here, redacted. Null: not turned on. */
  readonly terminal: TerminalHistory | null;
  /** Keeps a snapshot note per work item (F3). Reads and writes in this workspace only. */
  readonly snapshots: SnapshotEngine;
  /** The AI summaries the owner asked for (F3 AC3). */
  readonly summaries: SummaryRuns;
  /** Sees notes edited outside DeskOS. */
  readonly watcher: VaultWatcher;
  readonly packs: PackHost;
  readonly notes: NoteSchemaRegistry;
  /** The workspace folder: notes on disk, path-guarded to this folder. */
  readonly vault: Vault;
  /** Search over this workspace's notes only. */
  readonly index: NoteIndex;
  readonly jobs: JobRepository;
  /** Runs this workspace's jobs (F1): queue, sandboxes, agents, limits, recovery. */
  readonly jobQueue: JobManager;
  /** Ask (F13): this workspace's conversations, read and draft only. */
  readonly chat: ChatEngine;
  /** Modes saved from the UI. Config modes are in `config.modes`. */
  readonly modes: ModeStore;
  readonly #inbox: ApprovalInbox;
  readonly #proposals: WorkspaceProposalActions;
  readonly #pulls: JobPullRequests;
  readonly #scratch: ScratchSandboxProvider;
  readonly #schedule: SyncSchedule;
  readonly #packChanges: readonly { unsubscribe(): void }[];
  readonly #onError: (err: unknown) => void;
  #reevaluating: Promise<void> = Promise.resolve();
  #closing = false;

  private constructor(parts: {
    config: WorkspaceConfig;
    audit: AuditLog;
    approvals: ApprovalGate;
    inbox: ApprovalInbox;
    scheduler: Scheduler;
    secrets: SecretStore;
    connectors: ConnectorHost;
    signIns: SignIns;
    synced: SyncedItemStore;
    syncedSource: SyncedContextSource;
    triage: TriageList;
    suggestions: SuggestionRuns;
    replies: TriageReplies;
    sync: ConnectorSync;
    schedule: SyncSchedule;
    connectorAuth: ReadonlyMap<string, ConnectorAuth>;
    pastes: ReadonlyMap<string, PasteConnector>;
    servers: ReadonlyMap<string, ConnectorServer>;
    connectorProblems: ConnectorProblem[];
    terminal: TerminalHistory | null;
    snapshots: SnapshotEngine;
    summaries: SummaryRuns;
    watcher: VaultWatcher;
    packChanges: readonly { unsubscribe(): void }[];
    packs: PackHost;
    notes: NoteSchemaRegistry;
    vault: Vault;
    index: NoteIndex;
    jobs: JobRepository;
    modes: ModeStore;
    jobQueue: JobManager;
    chat: ChatEngine;
    proposals: WorkspaceProposalActions;
    pulls: JobPullRequests;
    unsent: UnsentStore;
    scratch: ScratchSandboxProvider;
    onError: (err: unknown) => void;
  }) {
    this.config = Object.freeze(parts.config);
    this.audit = parts.audit;
    this.approvals = parts.approvals;
    this.unsent = parts.unsent;
    this.#inbox = parts.inbox;
    this.scheduler = parts.scheduler;
    this.secrets = parts.secrets;
    this.connectors = parts.connectors;
    this.signIns = parts.signIns;
    this.synced = parts.synced;
    this.syncedSource = parts.syncedSource;
    this.triage = parts.triage;
    this.suggestions = parts.suggestions;
    this.replies = parts.replies;
    this.sync = parts.sync;
    this.#schedule = parts.schedule;
    this.connectorAuth = parts.connectorAuth;
    this.pastes = parts.pastes;
    this.servers = parts.servers;
    this.connectorProblems = Object.freeze(parts.connectorProblems);
    this.terminal = parts.terminal;
    this.snapshots = parts.snapshots;
    this.summaries = parts.summaries;
    this.watcher = parts.watcher;
    this.#packChanges = parts.packChanges;
    this.packs = parts.packs;
    this.notes = parts.notes;
    this.vault = parts.vault;
    this.index = parts.index;
    this.jobs = parts.jobs;
    this.modes = parts.modes;
    this.jobQueue = parts.jobQueue;
    this.chat = parts.chat;
    this.#proposals = parts.proposals;
    this.#pulls = parts.pulls;
    this.#scratch = parts.scratch;
    this.#onError = parts.onError;
  }

  get id(): string {
    return this.config.id;
  }

  static async open(opts: WorkspaceRuntimeOptions): Promise<WorkspaceRuntime> {
    const config = workspaceConfigSchema.parse(opts.config);
    const workspaceId = config.id;
    const internalDir = path.join(config.path, ".deskos");
    const onError = opts.onError ?? (() => {});
    const clock = opts.clock;
    const withClock = clock ? { clock } : {};
    await mkdir(config.path, { recursive: true });
    const audit = new AuditLog({ internalDir, workspaceId, ...withClock });
    const approvals = new ApprovalGate({
      internalDir,
      workspaceId,
      audit,
      bus: opts.bus,
      onError,
      ...withClock,
    });
    await approvals.start();
    // Claimed before any pack loads, so no feature can ever hold it.
    const inbox = approvals.claimInbox();
    const scheduler = new Scheduler({
      internalDir,
      workspaceId,
      bus: opts.bus,
      onError,
      ...withClock,
    });
    try {
      await scheduler.start();
    } catch (err) {
      // Do not leave the gate's sweep timer running for a workspace that failed to open.
      approvals.close();
      throw err;
    }
    const notes = new NoteSchemaRegistry();
    registerCoreNoteTypes(notes);
    const vault = new Vault({ root: config.path, schemas: notes, ...withClock });
    const { index } = await loadIndex(vault);
    const unsent = new UnsentStore({
      internalDir,
      workspaceId,
      bus: opts.bus,
      onError,
      ...withClock,
    });
    const jobs = new JobRepository({ internalDir, workspaceId, ...withClock });
    const secrets = new SecretStore({ internalDir, workspaceId, keychain: opts.keychain });
    let runtime: WorkspaceRuntime | null = null;
    const connectors = new ConnectorHost({
      workspaceId,
      audit,
      approvals,
      secrets,
      onError,
      onChange: () => {
        if (!runtime) return;
        runtime.#scheduleReevaluate();
        runtime.triage.connectorsChanged();
      },
      ...withClock,
    });
    const synced = new SyncedItemStore({ internalDir, workspaceId, onError, ...withClock });
    const sync = new ConnectorSync({
      internalDir,
      host: connectors,
      items: synced,
      onError,
      ...withClock,
    });
    // Before the packs, so features that need a connector find it.
    const connectorProblems: ConnectorProblem[] = [];
    const connectorAuth = new Map<string, ConnectorAuth>();
    const pastes = new Map<string, PasteConnector>();
    const servers = new Map<string, ConnectorServer>();
    const signIns = new SignIns({
      audit,
      othersHold:
        opts.othersHold ??
        (async (grant, id) => (await signIns.holders(grant)).some((other) => other !== id)),
      checkHealth: async (id) => {
        if (connectors.get(id)?.config.enabled) await connectors.checkHealth(id);
      },
      signedIn: async (id) => {
        if (!runtime) return;
        await runtime.#forget(id);
        await runtime.#schedule.soon(id);
      },
      signedOut: async (id) => {
        if (runtime) await runtime.#forget(id);
      },
      onError,
      ...withClock,
    });
    for (const entry of config.connectors) {
      const setup = await setUpConnector(
        entry,
        connectors,
        opts.connectorProviders ?? builtInConnectors(),
        {
          secret: (name) => secretSlot(secrets, entry.id, name),
          stateDir: connectorDir(config.path, entry.id),
          ...withClock,
        },
      );
      if (setup.ok) {
        connectorAuth.set(entry.id, setup.auth);
        if (setup.signIn) signIns.add(entry.id, setup.signIn);
        if (setup.pastes) pastes.set(entry.id, setup.pastes);
        if (setup.server) servers.set(entry.id, setup.server);
        continue;
      }
      const { problem } = setup;
      connectorProblems.push(problem);
      onError(
        new Error(`workspace ${workspaceId}: connector ${entry.id} is off: ${problem.problem}`),
      );
    }
    const schedule = new SyncSchedule({
      connectors,
      sync,
      scheduler,
      // Whether a server makes up new addresses for ever cannot be known.
      hurries: (id) => !servers.has(id),
      rawForMs: (config.retention.raw_days ?? DEFAULT_RAW_DAYS) * 86_400_000,
      onPurged: async (id, items) => {
        await audit.record({
          actor: SYSTEM,
          action: "connector.purged",
          outcome: "ok",
          target: id,
          data: { items },
        });
      },
      onError,
    });
    const history = new TerminalHistory({
      internalDir,
      workspaceId,
      folder: config.path,
      onError,
      ...(config.terminal.keep_days ? { keepDays: config.terminal.keep_days } : {}),
      ...withClock,
    });
    const terminal = config.terminal.capture ? history : null;
    const packs = new PackHost({
      workspaceId,
      folder: config.path,
      items: connectedItems(synced, connectors),
      ...(terminal ? { terminal } : {}),
      catalog: opts.catalog,
      audit,
      bus: opts.bus,
      scheduler,
      approvals,
      notes,
      connectorCapabilities: (kind) => connectors.capabilities(kind),
      onError,
      ...withClock,
    });
    const scratch = new ScratchSandboxProvider(withClock);
    const providers = (id: string): SandboxProvider | undefined =>
      id === SCRATCH_PROVIDER_ID ? scratch : packs.contribution(sandboxProviderPoint, id)?.value;
    const pulls = new JobPullRequests({
      workspaceId,
      targets: pullTargets(config.connectors, connectors),
      connectors,
      approvals,
      unsent,
      jobs,
      bus: opts.bus,
      onError,
      ...withClock,
    });
    const jobQueue = new JobManager({
      workspaceId,
      internalDir,
      workspaceRoot: config.path,
      jobs,
      audit,
      approvals,
      runner: opts.agentRunner ?? new ClaudeCodeRunner(withClock),
      providers,
      bus: opts.bus,
      onError,
      ...(config.jobs.test_command ? { testCommand: config.jobs.test_command } : {}),
      ...(config.jobs.test_timeout_ms ? { testTimeoutMs: config.jobs.test_timeout_ms } : {}),
      aiEnabled: () => aiEnabled(config),
      destinations: () => pulls.destinations,
      ...withClock,
    });
    // Core sources first, then any from enabled packs. All read only this workspace.
    // What connectors brought in, as each connector describes it (M4-T09).
    const syncedSource = new SyncedContextSource({ items: synced, host: connectors, ...withClock });
    const coreSources = [
      new NotesContextSource({ vault, index }),
      new WorkItemsContextSource({ vault, index }),
      new JobsContextSource({ jobs }),
      syncedSource,
    ];
    const sources = () => [
      ...coreSources,
      ...packs.contributions(chatContextSourcePoint).map((c) => c.value),
    ];
    // "Where I left off": core's providers first, then any from enabled packs.
    const bus = opts.bus.forWorkspace(workspaceId);
    const coreProviders = [
      {
        id: "core.threads",
        provider: new ThreadsContextProvider({ index, synced: syncedSource }),
      },
      {
        id: "core.events",
        provider: new EventsContextProvider({ index, synced: syncedSource, ...withClock }),
      },
      { id: "core.jobs", provider: new JobsContextProvider({ jobs, bus }) },
    ];
    const triageChanged = () => {
      bus.publish(triageChangedTopic, {}).catch(onError);
    };
    const triage = new TriageList({
      items: synced,
      host: connectors,
      marks: new TriageMarks({ internalDir, onError, ...withClock }),
      zone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
      signals: () =>
        packs.contributions(triageSignalPoint).map((c) => ({ id: c.id, provider: c.value })),
      onChange: triageChanged,
      onError,
      ...withClock,
    });
    const withinSeconds = config.context.update_within_seconds ?? DEFAULT_UPDATE_WITHIN_SECONDS;
    const workItemChanged = (id: string | null) => {
      bus.publish(workItemChangedTopic, { work_item: id }).catch(onError);
    };
    const snapshots = new SnapshotEngine({
      vault,
      index,
      providers: () => [
        ...coreProviders,
        ...packs.contributions(contextProviderPoint).map((c) => ({ id: c.id, provider: c.value })),
      ],
      delayMs: Math.max(1, withinSeconds - NOTICE_AND_GATHER_SECONDS) * 1000,
      onChange: workItemChanged,
      onError,
      ...withClock,
    });
    const watcher = new VaultWatcher(vault, index, {
      onChange: (changes) => snapshots.notesChanged(changes),
      onError,
      ...withClock,
    });
    const packChanges = [packEnabledTopic, packDisabledTopic, packFeaturesChangedTopic].map(
      (topic) =>
        bus.subscribe(topic, () => {
          snapshots.refresh();
          triage.signalsChanged();
        }),
    );
    // What accepted Ask proposals may do: vault drafts, and reply drafts into the inbox.
    // Jobs started from the assistant (Start on a job card): queued like any
    // other, sandboxed, and delivered only after approval.
    const startJob = async (input: { title: string; instructions: string }) => {
      const packProviders = packs.contributions(sandboxProviderPoint).map((c) => c.id);
      let provider = config.jobs.default_provider;
      let target = config.jobs.default_target;
      if (provider === undefined) {
        const first = packProviders[0];
        const isRepository = existsSync(path.join(config.path, ".git"));
        provider = first !== undefined && isRepository ? first : SCRATCH_PROVIDER_ID;
        if (provider !== SCRATCH_PROVIDER_ID && target === undefined) target = config.path;
      }
      if (provider !== SCRATCH_PROVIDER_ID && !packProviders.includes(provider)) {
        throw new ProposalNotPossibleError(`the default sandbox ${provider} is not available`);
      }
      try {
        return await jobQueue.create(
          {
            title: input.title.slice(0, 200),
            instructions: input.instructions,
            provider,
            source: "chat",
            ...(target === undefined ? {} : { target }),
          },
          OWNER,
        );
      } catch (err) {
        if (err instanceof AiDisabledError) throw new ProposalNotPossibleError(err.message);
        throw err;
      }
    };
    const proposals = new WorkspaceProposalActions({
      vault,
      index,
      sources,
      connectors,
      approvals,
      unsent,
      startJob,
      onError,
    });
    // What is asked of a model outside of jobs: the same model and switch for all of it.
    const asking = {
      model: opts.chatModel ?? new ClaudeCodeChatModel(withClock),
      audit,
      aiEnabled: () => aiEnabled(config),
      modelName: config.ai.chat_model ?? DEFAULT_CHAT_MODEL,
      ...(config.ai.chat_timeout_ms ? { timeoutMs: config.ai.chat_timeout_ms } : {}),
      onError,
      ...withClock,
    };
    const summaries = new SummaryRuns({
      vault,
      index,
      summarizer: new BriefSummarizer(asking),
      keep: (id, summary) => snapshots.keepSummary(id, summary),
      onChange: workItemChanged,
      onError,
    });
    const suggestions = new SuggestionRuns({
      items: synced,
      list: triage,
      suggester: new TriageSuggester({ ...asking, items: synced, host: connectors }),
      onChange: triageChanged,
      onError,
    });
    const replies = new TriageReplies({ list: triage, connectors, approvals, unsent, onError });
    const chat = new ChatEngine({
      ...asking,
      workspaceId,
      sources,
      proposals,
      store: new ConversationStore({ internalDir, workspaceId, ...withClock }),
      bus: opts.bus,
    });
    runtime = new WorkspaceRuntime({
      config,
      audit,
      approvals,
      inbox,
      scheduler,
      secrets,
      connectors,
      signIns,
      synced,
      syncedSource,
      triage,
      suggestions,
      replies,
      sync,
      schedule,
      connectorAuth,
      pastes,
      servers,
      connectorProblems,
      terminal,
      snapshots,
      summaries,
      watcher,
      packChanges,
      packs,
      notes,
      vault,
      index,
      jobs,
      modes: new ModeStore({ file: path.join(internalDir, "modes.json") }),
      jobQueue,
      chat,
      proposals,
      pulls,
      unsent,
      scratch,
      onError,
    });
    for (const id of config.packs) {
      try {
        await packs.enable(id);
      } catch (err) {
        onError(err);
      }
    }
    // Before any sync: what a removed connector brought in must not stay behind.
    await runtime.#forgetGone();
    if (terminal) await terminal.start();
    else await runtime.#forgetTerminal(history);
    await unsent.start();
    // Reply drafts still in the inbox from before a restart are sent once approved.
    proposals.start();
    replies.start();
    await pulls.start();
    if (opts.paused) await runtime.pause();
    // After the packs, so jobs that need a pack's sandbox provider find it.
    await jobQueue.start({ paused: opts.paused ?? false });
    if (opts.syncConnectors ?? true) await schedule.start();
    // Last: from here on it asks all of the above.
    snapshots.start();
    watcher.start();
    return runtime;
  }

  /** Whether this workspace's content may be sent to a model (SPEC 9.8). */
  get aiEnabled(): boolean {
    return aiEnabled(this.config);
  }

  /** Sandbox providers a job here can name: core's scratch folder and any from enabled packs. */
  sandboxProviders(): { id: string; label: string }[] {
    return [
      { id: SCRATCH_PROVIDER_ID, label: this.#scratch.label },
      ...this.packs
        .contributions(sandboxProviderPoint)
        .map((c) => ({ id: c.id, label: c.value.label })),
    ];
  }

  pending(): PendingAction[] {
    return this.#inbox.list();
  }

  /** Why approving a request would send nothing now. Null: it can be approved. */
  blocked(request: PendingAction): string | null {
    return (
      this.#proposals.blocked(request) ??
      this.replies.blocked(request) ??
      this.#pulls.blocked(request)
    );
  }

  /** How a job's work can be delivered, and what follows each way. */
  async deliveryModes(jobId: string): Promise<{ id: string; label: string; next?: string }[]> {
    return (await this.jobQueue.deliveryModes(jobId)).map((mode) => {
      const next = this.#pulls.next(mode);
      return { id: mode.id, label: mode.label, ...(next === null ? {} : { next }) };
    });
  }

  /** A request that could not be sent keeps waiting: approving would only use it up. */
  async approve(pendingId: string, note?: string): Promise<Approval> {
    const request = this.pending().find((p) => p.id === pendingId);
    const blocked = request ? this.blocked(request) : null;
    if (blocked !== null) throw new ApprovalBlockedError(blocked);
    return this.#inbox.approve(pendingId, { by: OWNER, ...(note === undefined ? {} : { note }) });
  }

  reject(pendingId: string, note?: string): Promise<Rejection> {
    return this.#inbox.reject(pendingId, { by: OWNER, ...(note === undefined ? {} : { note }) });
  }

  /**
   * Stores a connector's token or secret address, or removes it with null, then asks the
   * connector how it is: a refused token had turned it off. Without one, what it brought in is
   * deleted. So it is with another address, which is another calendar.
   */
  async setConnectorToken(
    id: string,
    token: string | null,
    by: AuditActor,
  ): Promise<ConnectorInfo | undefined> {
    const slot = secretSlot(this.secrets, id, "token");
    const startsOver =
      token === null ||
      (this.connectorAuth.get(id) === "address" && (await slot.get().catch(() => null)) !== token);
    if (token === null) await slot.delete();
    else await slot.set(token);
    await this.audit.record({
      actor: by,
      action: token === null ? "connector.token_removed" : "connector.token_set",
      outcome: "ok",
      target: id,
    });
    if (startsOver) await this.#forget(id);
    const info = await this.checkConnector(id);
    if (token !== null) await this.#schedule.soon(id);
    return info;
  }

  /**
   * Stores values a connector's server is given, by name, or removes them all with null, then
   * asks the connector how it is. The server starts again, so it gets the new ones. Without
   * values, what it brought in is deleted.
   */
  async setServerValues(
    id: string,
    values: Readonly<Record<string, string>> | null,
    by: AuditActor,
  ): Promise<ConnectorInfo | undefined> {
    const server = this.servers.get(id);
    if (!server) return undefined;
    if (values === null) await server.values.clear();
    else await server.values.set(values);
    server.stop();
    await this.audit.record({
      actor: by,
      action: values === null ? "connector.values_removed" : "connector.values_set",
      outcome: "ok",
      target: id,
      ...(values === null ? {} : { data: { names: Object.keys(values) } }),
    });
    if (values === null) await this.#forget(id);
    const info = await this.checkConnector(id);
    if (values !== null) await this.#schedule.soon(id);
    return info;
  }

  /** Keeps what the owner pasted. Undefined: nothing can be pasted there. The audit log gets no content. */
  async addPaste(
    id: string,
    input: PasteInput,
    by: AuditActor,
  ): Promise<{ paste: PasteSummary; isNew: boolean } | undefined> {
    const added = await this.pastes.get(id)?.add(input);
    if (added?.isNew) {
      await this.audit.record({
        actor: by,
        action: "connector.paste_added",
        outcome: "ok",
        target: id,
        data: { paste: added.paste.id },
      });
      await this.#schedule.soon(id);
    }
    return added;
  }

  /** False: there is no such paste. */
  async removePaste(id: string, pasteId: string, by: AuditActor): Promise<boolean> {
    if (!(await this.pastes.get(id)?.remove(pasteId))) return false;
    await this.audit.record({
      actor: by,
      action: "connector.paste_removed",
      outcome: "ok",
      target: id,
      data: { paste: pasteId },
    });
    await this.#schedule.soon(id);
    return true;
  }

  /**
   * The owner's choice of the mode that belongs to a work item, kept in its
   * note. Null takes it back. False: no such work item.
   */
  async setWorkItemMode(id: string, mode: string | null): Promise<boolean> {
    const items = new NoteRepository(this.vault, this.index, "work-item", workItemSchema);
    const item = await items.get(id);
    if (!item) return false;
    if (item.note.mode === (mode ?? undefined)) return true;
    await items.update(id, { mode: mode ?? undefined });
    await this.audit.record({
      actor: OWNER,
      action: "work_item.mode_set",
      outcome: "ok",
      target: id,
      data: { mode },
    });
    // The index has it already, so the watcher will not tell.
    this.snapshots.notesChanged({ upserted: [item.path], removed: [] });
    return true;
  }

  /** "Wrong priority": where the owner puts an item of `triage`, or back with null. */
  async markTriage(request: MarkRequest): Promise<MarkResult> {
    const result = await this.triage.mark(request);
    if (result.outcome === "changed") {
      await this.audit.record({
        actor: OWNER,
        action: "triage.priority_set",
        outcome: "ok",
        target: request.item,
        data: { priority: result.priority, was: result.was },
      });
    }
    return result;
  }

  /** Puts the owner's reply to an item of `triage` in the inbox. Sends nothing. */
  async replyToTriage(request: TriageReplyRequest): Promise<PendingAction> {
    const pending = await this.replies.draft(request, OWNER);
    await this.audit.record({
      actor: OWNER,
      action: "triage.reply_drafted",
      outcome: "ok",
      target: request.item,
      refs: { outputs: [`approvals:${pending.id}`] },
    });
    return pending;
  }

  /** Where a connector's sync stands, for the owner. Without the cursor, which is the source's. */
  async syncStatus(id: string): Promise<SyncStatus> {
    const [state, items] = await Promise.all([this.sync.state(id), this.synced.count(id)]);
    return {
      every_minutes: this.#schedule.everyMinutes(id),
      next_at: this.#schedule.nextAt(id, state?.error?.retry_at ?? null),
      running: this.sync.isRunning(id),
      last_ok_at: state?.last_ok_at ?? null,
      more: state?.more ?? false,
      error: state?.error ?? null,
      items,
    };
  }

  /** Syncs a connector now. False: it is not one that is read. */
  syncNow(id: string): Promise<boolean> {
    return this.#schedule.soon(id);
  }

  /** What the owner gave it, without showing any of it. A store that cannot be read has none to show. */
  async connectorStored(id: string): Promise<ConnectorStored> {
    const { signIns } = this;
    const takesClientSecret = signIns.has(id) && signIns.takesClientSecret(id);
    const values = this.connectorAuth.get(id) === "env" ? this.servers.get(id)?.values : undefined;
    const none = {
      has_secret: false,
      has_client_secret: takesClientSecret ? false : null,
      values: values?.names.map((name) => ({ name, is_set: false })) ?? null,
    };
    let names: string[];
    try {
      names = await this.secrets.names(`connector/${id}`);
    } catch (err) {
      if (err instanceof CorruptSecretsError) return none;
      throw err;
    }
    if (names.length === 0) return none;
    return {
      has_secret: true,
      has_client_secret: takesClientSecret ? names.includes(secretKey(id, "client-secret")) : null,
      // Which ones are set is sealed too. One that does not open counts as not set.
      values: values
        ? await values.status().catch((err: unknown) => {
            if (err instanceof CorruptSecretsError || err instanceof SecretsLockedError) {
              return none.values;
            }
            throw err;
          })
        : null,
    };
  }

  /** Asks a connector how it is, unless the config turns it off. */
  async checkConnector(id: string): Promise<ConnectorInfo | undefined> {
    if (this.connectors.get(id)?.config.enabled) await this.connectors.checkHealth(id);
    return this.connectors.get(id);
  }

  /** Kill switch for this workspace: blocks acts, stops scheduled work and syncs, stops agents. */
  async pause(): Promise<void> {
    this.approvals.pause();
    await this.scheduler.pause();
    await this.jobQueue.pause();
  }

  /** Interrupted jobs stay interrupted; the owner resumes each one. */
  resume(): void {
    this.approvals.resume();
    this.scheduler.resume();
    this.jobQueue.unpause();
  }

  get paused(): boolean {
    return this.approvals.paused;
  }

  /** Waits for any connector-driven re-check of pack features to finish. */
  settled(): Promise<void> {
    return this.#reevaluating;
  }

  async close(graceMs = 5000): Promise<void> {
    this.#closing = true;
    // Syncs end before the servers they read from, or that would count as a failure there.
    // Other scheduled work gets its grace period below.
    void this.scheduler.pause();
    await this.#schedule.idle();
    // Before what the providers read from closes. The next start gathers everything again.
    for (const s of this.#packChanges) s.unsubscribe();
    await this.watcher.stop();
    // Before the engine, which keeps what they made.
    await this.summaries.close();
    await this.snapshots.stop();
    const serversEnded = Promise.all([...this.servers.values()].map((server) => server.end()));
    await this.signIns.close();
    await this.#reevaluating;
    await this.chat.close().catch((err: unknown) => this.#onError(err));
    this.syncedSource.close();
    await this.suggestions.close();
    this.triage.close();
    this.#proposals.close();
    this.replies.close();
    // Running agents stop first and their jobs become interrupted (F1 AC2).
    await this.jobQueue.close().catch((err: unknown) => this.#onError(err));
    await this.#pulls.close();
    await this.packs.close();
    await this.terminal?.stop();
    await this.scheduler.stop(graceMs);
    this.approvals.close();
    await serversEnded;
    await saveIndexSnapshot(this.vault, this.index).catch((err: unknown) => this.#onError(err));
  }

  /** Recording is off: what was kept while it was on goes. */
  async #forgetTerminal(history: TerminalHistory): Promise<void> {
    try {
      const commands = await history.clear();
      if (commands === 0) return;
      await this.audit.record({
        actor: SYSTEM,
        action: "terminal.forgotten",
        outcome: "ok",
        data: { commands },
      });
    } catch (err) {
      this.#onError(err);
    }
  }

  /** Deletes what a connector brought in and all it remembers, but no pastes: only DeskOS has those. */
  async #forget(id: string): Promise<void> {
    // Inside the sync's lock: a sync that starts now cannot write to the folder as it goes.
    await this.sync.forget(id, async () => {
      if (this.pastes.has(id)) return;
      await this.triage.forget(id);
      await rm(connectorDir(this.config.path, id), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    });
  }

  /**
   * Forgets the connectors no longer in the config: their items, sync state, and
   * folder. A folder with pastes stays, so adding the connector again brings them back.
   * A connector whose entry is broken is still in the config and keeps what it has.
   */
  async #forgetGone(): Promise<void> {
    const configured = new Set(this.config.connectors.map((c) => c.id));
    const gone = new Set(await this.sync.known());
    for (const id of await connectorFolders(this.config.path)) {
      if (!(await holdsPastes(connectorDir(this.config.path, id)))) gone.add(id);
    }
    for (const id of [...gone].sort()) {
      if (configured.has(id)) continue;
      try {
        await this.sync.forget(id, async () => {
          const dir = connectorDir(this.config.path, id);
          if (await holdsPastes(dir)) return;
          await this.triage.forget(id);
          await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        });
        await this.audit.record({
          actor: SYSTEM,
          action: "connector.forgotten",
          outcome: "ok",
          target: id,
        });
      } catch (err) {
        this.#onError(err);
      }
    }
  }

  #scheduleReevaluate(): void {
    // A health check that outlived its sign-in can still end after the packs are gone.
    if (this.#closing) return;
    this.#reevaluating = this.#reevaluating
      .then(() => this.packs.reevaluate())
      .catch((err: unknown) => this.#onError(err));
  }
}

/** Connector ids that have a folder in the workspace, also ones no longer configured. */
async function connectorFolders(workspacePath: string): Promise<string[]> {
  try {
    const entries = await readdir(path.join(workspacePath, ".deskos", "connectors"), {
      withFileTypes: true,
    });
    return entries
      .filter((e) => e.isDirectory() && CONNECTOR_ID_PATTERN.test(e.name))
      .map((e) => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** A connector's own folder, for what it remembers. */
function connectorDir(workspacePath: string, id: string): string {
  return path.join(workspacePath, ".deskos", "connectors", id);
}

/** SPEC 9.8 and 12: AI is off for employer workspaces until the owner turns it on. */
export function aiEnabled(config: Pick<WorkspaceConfig, "type" | "ai">): boolean {
  return config.ai.enabled ?? config.type !== "employer";
}
