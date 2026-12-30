export {
  type AgentEvent,
  type AgentOutcome,
  type AgentRunner,
  type AgentRunRequest,
  agentEnv,
  ClaudeCodeRunner,
  type ClaudeCodeRunnerOptions,
  claudeArgs,
  DEFAULT_DISALLOWED_TOOLS,
  MAX_LINE_BYTES,
  SANDBOX_RULES,
  sandboxEnv,
} from "./agents/agent-runner.ts";
export { AiDisabledError } from "./ai-switch.ts";
export {
  type ActionSpec,
  type ActionSpecInput,
  type Approval,
  ApprovalDeniedError,
  ApprovalGate,
  type ApprovalGateOptions,
  type ApprovalInbox,
  actionSpecSchema,
  approvalRequestedTopic,
  approvalResolvedTopic,
  DEFAULT_APPROVAL_TTL_MS,
  DEFAULT_PENDING_TTL_MS,
  type Decision,
  type DenialReason,
  NotPendingError,
  type PendingAction,
  pendingActionSchema,
  type Rejection,
  type SubmitInput,
} from "./approvals/approval-gate.ts";
export {
  AUDIT_ACTOR_TYPES,
  AUDIT_OUTCOMES,
  type AuditActor,
  type AuditActorType,
  type AuditEntry,
  type AuditFilter,
  type AuditInput,
  AuditLog,
  type AuditLogOptions,
  type AuditOutcome,
  auditActorSchema,
  auditEntrySchema,
  REDACTED,
  redactSecretKeys,
} from "./audit/audit-log.ts";
export {
  CAPABILITIES,
  type Capability,
  CONNECTOR_KIND_PATTERN,
  capabilitySchema,
  connectorKindSchema,
} from "./capabilities.ts";
export {
  type AskHandle,
  type AskInput,
  ChatBusyError,
  ChatEngine,
  type ChatEngineOptions,
  type ChatStatus,
  chatDeletedTopic,
  chatDeltaTopic,
  chatMessageTopic,
  DEFAULT_HISTORY_CHARS,
  DEFAULT_SOURCE_TIMEOUT_MS,
  InvalidQuestionError,
  NoSuchProposalError,
  ProposalDecidedError,
  type ProposalOutcome,
} from "./chat/chat-engine.ts";
export {
  type ChatDataSection,
  type ChatFailure,
  type ChatModel,
  type ChatModelEvent,
  type ChatModelMessage,
  type ChatModelRequest,
  type ChatRole,
  MAX_ANSWER_CHARS,
} from "./chat/chat-model.ts";
export {
  ClaudeCodeChatModel,
  type ClaudeCodeChatModelOptions,
  chatArgs,
  DEFAULT_CHAT_MODEL,
  DEFAULT_CHAT_TIMEOUT_MS,
} from "./chat/claude-chat-model.ts";
export {
  type ChatContextSource,
  CONTEXT_ID_MAX,
  CONTEXT_KIND,
  type ContextBudget,
  type ContextItem,
  type ContextQuery,
  type ContextTarget,
  chatContextSourcePoint,
  citedRefs,
  DEFAULT_CONTEXT_BUDGET,
  foldWord,
  queryTerms,
  type ReplyTarget,
  type SelectedContext,
  selectContext,
  termOverlap,
} from "./chat/context.ts";
export {
  type ChatMessage,
  type ChatMessageInput,
  type ChatProposal,
  type ChatProposalInput,
  type ChatSourceRef,
  type Conversation,
  ConversationFullError,
  ConversationStore,
  type ConversationSummary,
  chatMessageSchema,
  chatProposalSchema,
  chatSourceRefSchema,
  conversationSchema,
  MAX_CONVERSATION_MESSAGES,
  MAX_PROPOSAL_BODY_CHARS,
  MAX_PROPOSAL_TITLE_CHARS,
  MAX_QUESTION_CHARS,
  MAX_TITLE_CHARS,
  NoSuchConversationError,
  NoSuchMessageError,
  PROPOSAL_KINDS,
  PROPOSAL_STATUSES,
  type ProposalKind,
  titleFrom,
} from "./chat/conversation-store.ts";
export {
  CHAT_JOB_MODE,
  CHAT_SYSTEM_PROMPT,
  CHAT_TALK_MODE,
  flattenConversation,
  newBoundary,
} from "./chat/prompt.ts";
export {
  CHAT_APPROVAL_SOURCE,
  CHAT_NOTES_FOLDER,
  type ProposalActions,
  ProposalNotPossibleError,
  type ProposalResult,
  WorkspaceProposalActions,
  type WorkspaceProposalActionsOptions,
} from "./chat/proposal-actions.ts";
export {
  applyProposalEdits,
  type ExtractedProposals,
  extractProposals,
  InvalidProposalEditError,
  MAX_PROPOSALS_PER_ANSWER,
  type ProposalEdits,
  proposalEditsSchema,
} from "./chat/proposals.ts";
export {
  JobsContextSource,
  NotesContextSource,
  WorkItemsContextSource,
} from "./chat/sources.ts";
export {
  type DescribedItem,
  type ItemDescriber,
  type RelatedItem,
  SyncedContextSource,
} from "./chat/synced-source.ts";
export { type Clock, systemClock, type TimerHandle } from "./clock.ts";
export { checkActText, HIDDEN_CHARACTERS, refuseRequest } from "./connectors/act-text.ts";
export type { ChatMessageData } from "./connectors/chat-message.ts";
export { type ConnectedItems, connectedItems } from "./connectors/connected-items.ts";
export {
  type ActRequest,
  type ActResult,
  actResultSchema,
  CONNECTOR_ID_PATTERN,
  CORE_CONNECTOR_KINDS,
  type Connector,
  type ConnectorConfig,
  type ConnectorConfigInput,
  ConnectorFailure,
  connectorConfigSchema,
  DESCRIBED_KINDS,
  type DescribedKind,
  type Draft,
  type DraftRequest,
  draftRequestSchema,
  draftSchema,
  type FetchPage,
  fetchPageSchema,
  HEALTH_STATUSES,
  type Health,
  type HealthReport,
  type HealthStatus,
  healthSchema,
  type ItemDescription,
  itemDescriptionSchema,
  type Listing,
  listingSchema,
  type RawItem,
  rawItemSchema,
  TRIAGE_SIGNALS,
  type TriageNote,
  type TriageSignal,
  triageNoteSchema,
  validateConnector,
} from "./connectors/connector.ts";
export {
  type ActBlock,
  ConnectorError,
  type ConnectorErrorCode,
  ConnectorHost,
  type ConnectorHostOptions,
  type ConnectorInfo,
  DEFAULT_CONNECTOR_CALL_TIMEOUT_MS,
} from "./connectors/connector-host.ts";
export {
  type ConnectorRequestInput,
  ConnectorRequests,
  type ConnectorRequestsOptions,
  type RequestEnd,
} from "./connectors/connector-requests.ts";
export {
  ConnectorSync,
  type ConnectorSyncOptions,
  DEFAULT_MAX_PAGES,
  type SyncOutcome,
  type SyncResult,
  type SyncState,
  syncStateSchema,
} from "./connectors/connector-sync.ts";
export {
  describeCalendarEvent,
  describeChatMessage,
  describeDocument,
  described,
  fieldLines,
  httpsLink,
  people,
  personName,
  purgedNote,
} from "./connectors/describe.ts";
export {
  type FolderLimits,
  type FolderListing,
  type FoundFile,
  isGone,
  isMissing,
  listFolder,
  openInFolder,
} from "./connectors/folder-listing.ts";
export {
  isRemoval,
  type StoredCounts,
  type SyncedItem,
  SyncedItemStore,
  type SyncedItemStoreOptions,
  type SyncedItemsListener,
  syncedItemSchema,
} from "./connectors/synced-items.ts";
export {
  approvalUnsentTopic,
  type UnsentAction,
  UnsentStore,
  type UnsentStoreOptions,
  unsentSchema,
} from "./connectors/unsent-store.ts";
export {
  type Brief,
  type BriefFact,
  type BriefSummaryView,
  type BriefWorkItem,
  briefOf,
  listWorkItems,
  readBrief,
  readSnapshot,
  workItemChangedTopic,
} from "./context/brief.ts";
export {
  EventsContextProvider,
  type RelatedItems,
  ThreadsContextProvider,
} from "./context/core-providers.ts";
export { JobsContextProvider } from "./context/jobs-provider.ts";
export {
  type ContextProvider,
  type ContextSubject,
  contextProviderPoint,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  factRef,
  type GatheredContext,
  type GatherOptions,
  gatherContext,
  MAX_FACT_CHARS,
  MAX_FACTS_PER_PROVIDER,
  type ProvidedFact,
  parseFactRef,
} from "./context/provider.ts";
export {
  type References,
  referencesOf,
  textHasLink,
  tidyLink,
} from "./context/references.ts";
export {
  DEFAULT_SNAPSHOT_DELAY_MS,
  DEFAULT_SNAPSHOT_REFRESH_MS,
  SnapshotEngine,
  type SnapshotEngineOptions,
} from "./context/snapshot-engine.ts";
export {
  BriefSummarizer,
  type BriefSummarizerOptions,
  type BriefSummary,
  briefSummarySchema,
  checkClaims,
  factId,
  MAX_SUMMARY_CLAIMS,
  SUMMARY_PROMPT_VERSION,
  SUMMARY_SYSTEM_PROMPT,
  type SummaryClaim,
  type SummaryResult,
  type SummarySource,
  standingSummary,
  storedSummary,
  summaryClaimSchema,
  summarySources,
  workItemFact,
} from "./context/summary.ts";
export {
  NoSuchWorkItemError,
  SummaryBusyError,
  type SummaryProblem,
  type SummaryRun,
  SummaryRuns,
  type SummaryRunsOptions,
} from "./context/summary-runs.ts";
export {
  type CreateJobInput,
  JOB_LIMITS,
  JOB_STATES,
  type Job,
  type JobLimit,
  type JobPatch,
  JobRepository,
  type JobState,
  jobBudgetSchema,
  jobSchema,
  operationalShape,
  sandboxRecordSchema,
  WorkspaceMismatchError,
} from "./entities/jobs.ts";
export {
  DEFAULT_NOTE_FOLDERS,
  NoteRepository,
  type StoredNote,
} from "./entities/note-repository.ts";
export {
  type Artifact,
  artifactSchema,
  CORE_NOTE_TYPES,
  type ContextFact,
  type ContextSnapshot,
  type CoreNoteType,
  contextFactSchema,
  contextSnapshotSchema,
  eventSchema,
  type Person,
  PRIORITIES,
  personSchema,
  registerCoreNoteTypes,
  type Thread,
  type TimelineEvent,
  threadSchema,
  WORK_ITEM_STATUSES,
  type WorkItem,
  workItemSchema,
} from "./entities/notes.ts";
export {
  type BusEvent,
  type BusHandler,
  defineTopic,
  EventBus,
  type EventBusOptions,
  type SubscribeOptions,
  type Subscription,
  type Topic,
  WorkspaceBus,
} from "./events/bus.ts";
export {
  CONTINUE_PROMPT,
  DEFAULT_JOB_CONCURRENCY,
  DeliveryRefusedError,
  JobBusyError,
  type JobLogEntry,
  JobManager,
  type JobManagerOptions,
  jobLogTopic,
  jobStateTopic,
  jobUpdatedTopic,
  MIN_RUN_BUDGET_USD,
  NoSuchJobError,
  raise as raiseJobLimit,
} from "./jobs/job-manager.ts";
export {
  assertTransition,
  canTransition,
  FINAL_JOB_STATES,
  IllegalTransitionError,
  JOB_TRANSITIONS,
} from "./jobs/job-states.ts";
export {
  DEFAULT_TEST_TIMEOUT_MS,
  type RunTestsOptions,
  runTests,
  TEST_OUTCOMES,
  TEST_OUTPUT_BYTES,
  type TestOutcome,
  type TestRunResult,
} from "./jobs/test-run.ts";
export {
  ACTION_ITEM_FLAGS,
  ACTION_ITEMS_PROMPT_VERSION,
  ACTION_ITEMS_SYSTEM_PROMPT,
  type ActionItem,
  type ActionItemFlag,
  actionItemSchema,
  type ExtractionResult,
  MAX_ACTION_ITEMS,
  MAX_MEETING_CHARS,
  type Meeting,
  type MeetingEvent,
  MeetingExtractor,
  type MeetingExtractorOptions,
  type MeetingItems,
  type MeetingText,
  meetingEvent,
  meetingItemsSchema,
  prepareMeeting,
  readActionItems,
} from "./meetings/action-items.ts";
export {
  type MeetingPerson,
  matchPerson,
  meetingPersonSchema,
  peopleListed,
  readTranscript,
  speakersIn,
} from "./meetings/people.ts";
export {
  type ActivationItem,
  type ActivationItemStatus,
  type ActivationResult,
  type ActivationStatus,
  activateMode,
  describeOpen,
  zoneLabel,
} from "./modes/activation.ts";
export {
  type CaptureOptions,
  type CaptureResult,
  captureLayout,
  toOpenEntry,
  zoneOf,
} from "./modes/capture.ts";
export {
  mapMonitor,
  NoMonitorsError,
  orderMonitors,
  type ResolvedLayout,
  type ResolveOptions,
  resolveLayout,
  zoneRect,
} from "./modes/layout-resolver.ts";
export {
  type LayoutEntry,
  layoutEntrySchema,
  MAX_LAYOUT_MONITORS,
  type Mode,
  type ModeInput,
  modeSchema,
  type OpenEntry,
  openEntrySchema,
  toOpenTarget,
  ZONE_NAMES,
  ZONES,
  type Zone,
  type ZoneName,
  zoneSchema,
} from "./modes/mode.ts";
export {
  MAX_MODES,
  ModeConflictError,
  ModeStore,
  type ModeStoreOptions,
  type SaveModeOptions,
  UnknownModeError,
} from "./modes/mode-store.ts";
export {
  type Disposable,
  failed,
  HOTKEY_MODIFIERS,
  type Hotkey,
  type HotkeyModifier,
  type Monitor,
  monitorSchema,
  notificationSchema,
  type OpenTarget,
  type OsAdapter,
  type OsCapabilities,
  type OsNotification,
  type OsResult,
  ok,
  openTargetSchema,
  type Placement,
  type PlacementReport,
  type Platform,
  parseHotkey,
  placementSchema,
  type Rect,
  type ResolvedMode,
  rectSchema,
  resolvedModeSchema,
  unsupported,
  type WindowInfo,
  type WindowRef,
  windowInfoSchema,
} from "./os/os-adapter.ts";
export {
  type Contribution,
  commandPoint,
  defineExtensionPoint,
  type ExtensionPoint,
  ExtensionRegistry,
  panelPoint,
} from "./packs/extension-points.ts";
export {
  DEFAULT_VOCABULARY,
  definePack,
  FEATURE_ID_PATTERN,
  type FeatureModule,
  type FeatureNeed,
  featureNeedSchema,
  type Label,
  labelSchema,
  PACK_ID_PATTERN,
  type Pack,
  PackCatalog,
  type PackInput,
  type PackManifest,
  type PackManifestInput,
  packManifestSchema,
  RESERVED_PACK_IDS,
  VOCABULARY_KEYS,
  type VocabularyKey,
} from "./packs/pack.ts";
export {
  DEFAULT_REGISTER_TIMEOUT_MS,
  type FeatureContext,
  type FeatureState,
  type FeatureStatus,
  type PackApprovals,
  type PackBus,
  PackHost,
  type PackHostOptions,
  type PackScheduler,
  type PackStatus,
  packDisabledTopic,
  packEnabledTopic,
  packFeaturesChangedTopic,
} from "./packs/pack-host.ts";
export {
  type RedactionResult,
  redactSecrets,
  SECRET_MARK,
  SECRET_RULES,
} from "./redact/secrets.ts";
export {
  CHANGE_STATUSES,
  type ChangedFile,
  type ChangeStatus,
  type DeliveryMode,
  type DeliveryResult,
  type DeliveryScope,
  isInsideRoots,
  type PreparedDelivery,
  type Sandbox,
  type SandboxDiff,
  type SandboxProvider,
  SandboxScopeError,
  type SandboxSpec,
  ScratchSandboxProvider,
  sandboxDirName,
  sandboxProviderPoint,
} from "./sandbox/sandbox.ts";
export {
  lastRunSchema,
  MAX_TIMER_MS,
  runFailedTopic,
  runInterruptedTopic,
  runMarkerSchema,
  runSkippedTopic,
  runStartedTopic,
  runSucceededTopic,
  type ScheduledTask,
  Scheduler,
  type SchedulerOptions,
  scheduledTaskSchema,
  TASK_STATES,
  type TaskHandler,
  type TaskRunContext,
  type TaskState,
  taskInvalidTopic,
  type UpsertTaskInput,
} from "./scheduler/scheduler.ts";
export {
  firstRunAt,
  isValidTimeZone,
  nextRunAfter,
  type Trigger,
  type TriggerInput,
  triggerSchema,
} from "./scheduler/triggers.ts";
export {
  emptyChanges,
  INDEX_SNAPSHOT_FILE,
  type IndexChanges,
  loadIndex,
  reconcileIndex,
  saveIndexSnapshot,
  snapshotPath,
  syncNote,
} from "./search/index-sync.ts";
export {
  type FileStamp,
  INDEX_SNAPSHOT_FORMAT,
  type IndexedNote,
  indexedNoteSchema,
  NoteIndex,
  type NoteSearchHit,
  type NoteSearchOptions,
  noteTitle,
} from "./search/note-index.ts";
export {
  nodeWatch,
  VaultWatcher,
  type VaultWatcherOptions,
  type WatchFn,
} from "./search/vault-watcher.ts";
export {
  CorruptSecretsError,
  type Keychain,
  SecretStore,
  type SecretStoreOptions,
  SecretsLockedError,
} from "./secrets/secret-store.ts";
export {
  type AtomicFs,
  type AtomicWriteOptions,
  errorCode,
  nodeAtomicFs,
  writeFileAtomic,
} from "./storage/atomic.ts";
export { CorruptRecordError, JsonStore } from "./storage/json-store.ts";
export { JsonlLog, type JsonlLogOptions, type JsonlReadResult } from "./storage/jsonl-log.ts";
export { SnapshotStore } from "./storage/snapshot-store.ts";
export {
  DEFAULT_TERMINAL_KEEP_DAYS,
  MAX_TERMINAL_RECORDS,
  TerminalHistory,
  type TerminalHistoryOptions,
  type TerminalInput,
  type TerminalRecord,
  type TerminalView,
} from "./terminal/history.ts";
export { dueDate, findDue } from "./triage/deadline.ts";
export {
  FEEDBACK_WEIGHTS,
  type FeedbackCode,
  MAX_LEARNED_MARKS,
  markTriage,
  type TriageMark,
  triageMarkSchema,
} from "./triage/feedback.ts";
export {
  MAX_FOUND_POINTS,
  type TriageFinding,
  type TriageSignalProvider,
  triageSignalPoint,
} from "./triage/findings.ts";
export {
  type TriageEvidence,
  type TriageHost,
  type TriageItem,
  triageItemOf,
} from "./triage/item.ts";
export { joinSources } from "./triage/join.ts";
export { findLinks, pageOf } from "./triage/links.ts";
export {
  type MarkRequest,
  type MarkResult,
  TriageList,
  type TriageListOptions,
  triageChangedTopic,
} from "./triage/list.ts";
export { MAX_TRIAGE_MARKS, TriageMarks, type TriageMarksOptions } from "./triage/marks.ts";
export {
  threadKey,
  triageCalendarEvent,
  triageChatMessage,
  triageSender,
} from "./triage/notes.ts";
export { TRIAGE_PRIORITIES, type TriagePriority } from "./triage/priority.ts";
export { findQuestion } from "./triage/question.ts";
export {
  type RankedTriageItem,
  rankTriage,
  TRIAGE_WEIGHTS,
  type TriageReason,
  type TriageReasonCode,
} from "./triage/rank.ts";
export {
  ReplyNotPossibleError,
  type ReplyState,
  ReplyWaitingError,
  TRIAGE_APPROVAL_SOURCE,
  TriageReplies,
  type TriageRepliesOptions,
  type TriageReplyRequest,
} from "./triage/replies.ts";
export {
  readSuggestion,
  SUGGESTION_PROMPT_VERSION,
  SUGGESTION_SYSTEM_PROMPT,
  type SuggestionResult,
  suggestionSources,
  TriageSuggester,
  type TriageSuggesterOptions,
  type TriageSuggestion,
  triageSuggestionSchema,
} from "./triage/suggest.ts";
export {
  NoSuchTriageItemError,
  SuggestionBusyError,
  type SuggestionProblem,
  SuggestionRuns,
  type SuggestionRunsOptions,
  type SuggestionState,
  TriageItemChangedError,
} from "./triage/suggestion-runs.ts";
export { foldThreads, MAX_THREAD_EVIDENCE } from "./triage/thread.ts";
export { canonicalJson, sha256Json } from "./util/canonical-json.ts";
export { KeyedLock } from "./util/keyed-lock.ts";
export {
  CommandNotFoundError,
  type ResolvedCommand,
  resolveCommand,
  UnsafeCommandError,
} from "./util/resolve-command.ts";
export {
  type RunProcessOptions,
  type RunProcessResult,
  runProcess,
  SpawnError,
} from "./util/run-process.ts";
export { cutText, oneLine, shortLine, tidyText, visibleText } from "./util/text.ts";
export {
  FrontmatterError,
  type ParsedNote,
  parseNote,
  serializeNote,
} from "./vault/frontmatter.ts";
export { isNoteType, noteFileName, randomShortId, slugify } from "./vault/naming.ts";
export {
  type BaseNoteFrontmatter,
  baseNoteSchema,
  baseNoteShape,
  type Derived,
  defineNoteSchema,
  derivedSchema,
  NOTE_SCHEMA_VERSION,
  type NoteSchema,
  NoteSchemaRegistry,
  noteTimestampSchema,
} from "./vault/schema.ts";
export {
  type CreateNoteInput,
  INTERNAL_DIR,
  type NoteReadResult,
  NoteValidationError,
  normalizeNotePath,
  Vault,
  type VaultOptions,
  VaultPathError,
} from "./vault/vault.ts";
