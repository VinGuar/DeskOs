# Tasks
Legend: [ ] todo, [~] in progress, [x] done (tests green), [!] blocked

A task is `[x]` only when its tests are green in CI on all three OSes (SPEC 10.9).
`[~] local` means code complete and green locally, not yet green in CI.

## M0: Scaffold and handoff system (complete 2026-11-05, CI run 42082959833)
- [x] M0-T01 Init pnpm monorepo, TS strict, lint, format, editorconfig, `.gitignore`.
- [x] M0-T02 Create `CLAUDE.md`, `docs/PROGRESS.md`, `docs/TASKS.md`, `docs/DECISIONS.md`, `docs/TESTING.md`, `docs/RUNBOOK.md`.
- [x] M0-T03 GitHub Actions matrix (ubuntu, macos, windows): install, lint, typecheck, unit tests.
- [x] M0-T04 `testkit` skeleton: fake `claude` binary (scriptable), fixture loader, fake clock.
- [x] M0-T05 Boundary test: banned-terms check for `packages/core` and `packages/ui-core`.
- [x] M0-T06 Secret scanning in CI (gitleaks) and a pre-commit hook.
Exit: CI green on 3 OSes. A fresh AI session can resume using only the repo docs. Met.

## M1: Core engine and generalization foundations (complete 2026-12-01, CI run 46742527891)
- [x] M1-T01 (CI run 42084790274) Vault engine: frontmatter schemas per entity type (zod), atomic file read/write, file watcher, in-memory index builder plus snapshot persistence, rebuild-from-scratch tests, operational JSON/JSONL storage with atomic writes.
- [x] M1-T02 (CI run 42087947882) Core entity schemas (zod) and repositories for all entities in 3.2.
- [x] M1-T03 (CI run 45526634180) Event bus and job scheduler (persistent, restart-safe).
- [x] M1-T04 (CI run 46732003561) ApprovalGate, PendingAction, Approval, and append-only audit log.
- [x] M1-T05 (CI run 46734962336) Pack host: load, enable/disable per workspace, register features/panels/jobs/providers; unload cleanly.
- [x] M1-T06 (CI run 46742527891) Connector interface, fake connector, secrets store on OS keychain (with test double).
- [x] M1-T07 (CI run 46742527891) Daemon HTTP + WebSocket, bound to 127.0.0.1, random per-install token, origin checks.
- [x] M1-T08 (CI run 46742527891) Web UI shell, panel framework, workspace switcher, command palette skeleton, theme.
- [x] M1-T09 (CI run 46742527891) OsAdapter interface and `os-fake`.
- [x] M1-T10 (CI run 46742527891) Isolation tests: two workspaces never leak data through repos, search, jobs, prompts, or panels. Test a workspace with zero company connectors.
- [x] M1-T11 (CI run 46742527891) A tiny throwaway `pack-hello` (non-SWE vocabulary) used only in tests to prove the pack API.
Exit: UI shows an empty dashboard with working workspace switching, approvals inbox, and audit log. All isolation and boundary tests pass. Met: Playwright `apps/web/e2e/shell.spec.ts` and `apps/daemon/src/isolation.test.ts`, green on all OSes in run 46742527891. Prompt isolation is added with the agent runner in M2-T02 (no prompts exist yet).

## M2: Agent queue (F1) and `pack-swe` foundation
- [x] M2-T01 (CI run 51139642322) `pack-swe` skeleton, vocabulary, git sandbox provider (worktrees), Windows path tests.
- [x] M2-T02 (CI run 51139642322) `AgentRunner` for Claude Code headless, with verified CLI flags recorded in DECISIONS.md. Fake claude binary integration tests.
- [x] M2-T03 (CI run 51139642322) Job state machine, budgets and limits, orphan detection and resume. `JobManager` wired into the workspace runtime and kill switch.
- [x] M2-T04 (CI run 51144118727) Queue UI and review screen (diff view, event log, test results, approve/reject/request changes). Test results land with M2-T05, approve with M2-T06, open in editor with M3 (see DECISIONS.md).
- [x] M2-T05 (CI run 51162811523) Post-run test execution in sandbox with configurable command, captured results.
- [x] M2-T06 (CI run 51162811523) Approve path: open PR or merge behind the approval gate. Merge now; open PR with the GitHub connector (M4-T01, M4-T06), see DECISIONS.md.
Exit: all F1 AC met. Demo: 3 parallel agent jobs on a sample repo, reviewed and approved from the UI. Met: F1 AC tests green on all OSes in run 51188170916 (open PR delivery moved to M4, see DECISIONS.md); demo run 2026-12-22 on Windows with three real jobs (TESTING.md), approvals made through the API the UI calls rather than by clicking.

## M2b: Ask chat basics (F13)
- [x] M2b-T01 (CI run 51162811523) Chat engine in core: conversation store, `ChatModel` interface, fake chat model, Claude Code CLI print mode with every tool disabled (verify flags), streaming, AI-off check, workspace scope.
- [x] M2b-T02 (CI run 51162811523) Context sources: `chat-context-source` extension point, core sources (notes, work items, jobs), retrieval, size budget, delimited untrusted data, citations.
- [x] M2b-T03 (CI run 51188170916) Proposals (note, work item, prefilled job, reply draft into Approvals), all needing a click; bypass hunt and injection corpus.
- [x] M2b-T04 (CI run 51188170916) UI: Chat view, chat panel over any view (Ctrl/Cmd+J, palette "Ask"), streaming, citations, conversation list and delete.
- [x] M2b-T05 (CI run 51188170916) Job chat: live transcript of a job's events with reply (request changes) and stop (cancel).
- [x] M2b-T06 (CI run 51188170916) Tests and e2e for F13 AC; eval fixtures for grounding.
Exit: F13 AC met for notes, work items, and jobs. Met: AC1 to AC7 tests (TESTING.md, Ask) green on all OSes in run 51188170916; real-CLI owner checks pass. Still owed by the owner: `pnpm eval` on the real model.

## M3: Modes (F2), OS adapters, hotkeys
- [x] M3-T01 (CI run 51188170916) Layout resolver (pure), monitor degradation, property tests.
- [x] M3-T02 (CI run 51239600065; run 51242157722 proves the helper builds) `os-mac` adapter. `packages/adapters/os-mac`, DECISIONS.md "mac adapter (M3-T02)". Not yet tried on a real Mac by a person (M3 exit).
- [x] M3-T03 (CI run 51211260072) `os-windows` adapter. Checked on a real Windows 11 desk (TESTING.md D1 to D11). No FancyZones integration (DECISIONS.md "Windows adapter (M3-T03)").
- [x] M3-T04 (CI run 51239600065) `os-linux` best-effort adapter. `packages/adapters/os-linux`, DECISIONS.md "Linux adapter (M3-T04)". Checked on Xvfb, bare and under openbox; X11 only, GNOME and KDE not tried.
- [x] M3-T05 (CI run 51239600065) Adapter contract test suite run against every adapter: the fake one, Windows, mac, and Linux (on Xvfb).
- [x] M3-T06 (CI run 51211260072) Modes UI: create, edit, save current layout, hotkey binding.
- [x] M3-T07 (CI run 51211260072) Manual test checklist for real machines in `docs/TESTING.md` (D1 to D14). Windows results in; macOS and Linux come with their adapters.
Exit: F2 AC met. Mode switching works on a real mac and a real Windows machine (owner verifies).

## M4: Connectors (read-only first, then drafts)
- [x] M4-T01 (CI run 51255043347) GitHub connector: read-only client, `health` and `fetchSince`, config and token wiring. Not yet tried with a real token (owner).
- [x] M4-T02 (CI run 51304329244) Google connector (Calendar, Gmail, Drive/Docs read). Part 1 done: sign-in package, daemon wiring, `connect` command, calendar `health`. Part 2a done: Calendar `fetchSince`. Part 2b-1 done: reader for iCalendar files. Part 2b-2a done: the calendar feed and file connector. Part 2b-2b done: its config, daemon wiring, and `connect`. Part 3a done: the Gmail connector on a scripted mailbox. Part 3b done: its config and daemon wiring. Part 4a done: the Google Docs connector on a scripted Drive. Part 4b done: its config and daemon wiring. Part 5a done: documents from a local folder, the docs fallback SPEC section 8 requires. Part 5b-1 done: reader for exported mail files (`.eml`, mbox). Part 5b-2 done: the connector over an import folder, with config and daemon wiring. Part 5b-3a done: paste-in for email and chat, connector and daemon routes. Part 5b-3b done: the UI for it. Not yet tried with a real Google account (owner).
- [x] M4-T03 (CI run 51312769741) Slack connector. Part 1 done: docs check and read-only client. Part 2 done: the connector on a scripted Slack. Part 3 done: config, connecting, and setup steps. Not yet tried with a real token (owner).
- [x] M4-T04 (CI run 51325300932) Microsoft Graph connector (Outlook mail and calendar read). Part 1 done: docs check, sign-in, read-only client. Part 2 done: the mail connector on a scripted mailbox. Part 3 done: the calendar connector on a scripted calendar. Part 4 done: config, connecting, and setup steps. Not yet tried with a real account (owner).
- [x] M4-T05 (CI run 51335472526) MCP bridge connector: local servers, resources and owner-listed tools as documents, config and `connect`. Not tried with a third-party server.
- [x] M4-T06 (CI run 51366692560) Draft support per connector. Send/act implemented but disabled by default and gated. GitHub comments and pull requests, Slack messages and thread replies, Gmail and Outlook replies.
- [x] M4-T07 (CI run 52640038945) Sync engine: cursors, pagination, backoff, rate limits, token refresh, revocation, health panel. Parts 1, 2, and 3 done: the engine, the store for items, the daemon syncing on a schedule, and the Connectors view with connecting there. Part 4: connectors gone from the config forgotten, sweeping (Google Calendar, Gmail), purging. All parts done.
- [ ] M4-T08 Contract tests with recorded, scrubbed fixtures for every connector, plus failure modes. Part 1 done: one contract suite every connector answers, with failure modes, on its scripted service. Part 2 done: a public calendar feed recorded and replayed. Part 3 done: the `record` command, a deny-by-default scrubber, and replays of every recording. Left: the owner records Google, Slack, and Microsoft (RUNBOOK "Recording a connector for tests").
- [x] M4-T09 (CI run 52640038945) Ask (F13) context sources for each connector, with citations; re-run F13 isolation, AI-off, injection tests. every connector describes its items, one context source searches them, citations open an item view, replies draft through the connector.
Exit: connectors sync into a workspace, health visible, no writes possible without approval.

## M5: Context restore (F3), triage (F4), meeting to agents (F5)
- [x] M5-T01 Context providers in `pack-swe` and generic providers in core. Part 1 done: the provider contract, and core's conversations and events. Part 2a done: jobs (core) and the repository (`pack-swe`). Part 2b-1 done: the linked pull request, its reviews and checks. Part 2b-2 done: its unresolved review comments. Part 3a done: terminal history (opt-in store, redaction, facts). Part 3b-1 done: the recorder, and a wrapper that runs one command and keeps it. Part 3b-2 done: lines for shell profiles that record commands by themselves.
- [x] M5-T02 Snapshot engine and brief UI, AI-off fallback, citation checker. Part 1 done: the engine in core (1a), run by the daemon (1b). Part 2 done: the brief from facts alone (2a), its UI (2b), restore with the matching mode (2c). Part 3 done: the AI summary and its citation checker in core (3a), kept and served by the daemon (3b-1), on the brief page (3b-2).
- [x] M5-T03 Triage ingestion, normalization, dedupe. Part 1a done: the triage item, from mail, chat, and invitations. Part 1b done: GitHub. Part 1c done: deadlines in text. Part 2a done: one item per thread. Part 2b done: joining across sources. Part 3 done: the daemon keeps the list and serves it. Green on all six in CI run 52765077502 (`9f5f204`).
- [x] M5-T04 Deterministic ranking and reasons, feedback weights, AI ask-extraction and draft replies. Part 1 done: ranking with reasons. Part 2a done: the owner's "wrong priority" marks in the ranking (core). Part 2b done: the marks are kept, and a daemon route sets them. Part 3a done: the AI pass in core, a traceable ask and a reply to start from. Part 3b done: the daemon makes one when asked, and serves it with its item. Part 3c done: a reply is drafted into Approvals and sent once approved, with a test over every send path (AC4). Part 4 done: failing checks as a signal from the SWE pack, through an extension point. CI run 52780308336 (`3fa07b4`).
- [x] M5-T05 Triage UI with keyboard-first flow. Part 1: the list, reading only. Part 2: the keyboard flow and marking a priority. Part 3a: suggestions. Part 3b: replies.
- [ ] M5-T06 Meeting to agents: extraction, review list, WorkItem and Job creation. Part 1: extraction in core. Part 2: in the daemon. Part 3: the review list. Part 4: repositories (pack-swe).
- [ ] M5-T07 Eval harness with fixtures for F3, F4, F5.
- [ ] M5-T08 Ask (F13) sources for meetings (transcripts, decisions, action items) and triage items.
Exit: F3, F4, F5 AC met. v1 usable product. Owner dogfoods for a week.

## M6: Pre-review (F6), prep (F8), dashboard (F11), incident (F7)
- [ ] M6-T01 PR pre-review.
- [ ] M6-T02 Meeting prep with scheduler.
- [ ] M6-T03 Dashboard panels and glance mode.
- [ ] M6-T04 Incident mode and read-only investigation agent.
Exit: F6, F7, F8, F11 AC met.

## M7: Wins log (F9), capture and recall (F10), standup (F12), polish
- [ ] M7-T01 Wins log and export.
- [ ] M7-T02 Capture hotkey and search, index maintenance and rebuild. Ask (F13) and search share one retrieval path; a capture can go straight to Ask.
- [ ] M7-T03 Auto standup.
- [ ] M7-T04 First-run onboarding, empty/error states, accessibility pass, performance pass.
- [ ] M7-T05 Packaging for mac and Windows, auto-start option, `docs/RUNBOOK.md` complete.
Exit: F9, F10, F12 AC met. Startup and idle budgets met.

## M8: Generalization proof
- [ ] M8-T01 `pack-general`. Zero changes to `packages/core` allowed.
- [ ] M8-T02 `pack-builder` per SPEC 3.5.
- [ ] M8-T03 Side-project workspace e2e test, no company connectors.
- [ ] M8-T04 `docs/PACK_AUTHORING.md`.
- [ ] M8-T05 Role-adaptation review doc.
Exit: pack-general works end to end with zero core edits. Two workspaces of different types run side by side with verified isolation.

## M9
- [ ] M9-T01 do rigorous testing and thinking to ensure its ready to go and that its secure and that its just perfect. then, write down a bunch of ideas / suggestions i can go over that u think we can improve it with like new features or chanigng things etc. rmbr i need this to help me when im working a 9-5 as a swe or ai engineer or whatever i end up doing.
