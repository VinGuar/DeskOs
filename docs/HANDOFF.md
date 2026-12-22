# Handoff
Last updated: 2026-12-22, Claude Code session 7, after: Home became the assistant at the owner's request ("Make this a job" box, one-click Start, job chat while the agent works, Queue form removed). pnpm check and 16/16 e2e green locally. M3-T06 UI not started.

Short "resume here" file. Rewrite it after every finished step (code pushed, CI result in, task flipped, blocker hit), not just at session end. Keep it under about 100 lines: history goes in PROGRESS.md, rationale in DECISIONS.md.

## Resume here
- Assistant (owner's request, not a TASKS.md item): Home view = `packages/ui-core/src/shell/home.tsx` (`HomeView`, `homeJobs`). Composer checkbox "Make this a job" in `chat.tsx` sends `as_job`; job cards say "Start job" and call `accept(..., { start: true })`; a started card shows the job's state (`jobStatus` from App) and "Open job". Core: `CHAT_JOB_MODE` / `CHAT_TALK_MODE` in `chat/prompt.ts`, filter in `ChatEngine`, `ProposalActions.startJob`. Daemon: `startJob` in `workspace-runtime.ts` (config `jobs.default_provider`, `jobs.default_target`), `POST jobs/:id/say`. Job chat (`job-chat.tsx`): message box in review and while working (`replyMode` "working"), queued messages labeled `WAITING_LABEL`; `JobManager.say` and `pending_messages`. Queue has no form; e2e make jobs through the API (`startJob` helper in `apps/web/e2e/queue.spec.ts`), and `home.spec.ts` covers the full flow. File order matters: e2e share one daemon and run alphabetically (`home` before `queue`). DECISIONS.md "Home is the assistant".
- Demo daemon for the owner (if still running): port 47900, `DESKOS_HOME` and token in this session's scratchpad. Restart after `pnpm build` to show new UI.
- M2 exit: every M2 and M2b real-machine item in TESTING.md is ticked (Windows). M2 completes once CI is green on all six jobs including macOS. Still owed by the owner: install the standalone `claude` CLI on PATH (only the VS Code extension's copy exists here), `pnpm eval`, and a mac run of the checks when M3 needs one.
- Done so far: M0, M1 (run 46742527891), SPEC 10.2 coverage and mutation testing, M2-T01 to M2-T06 code (last four green in run 51162811523 on `fcb6b20`, all six jobs incl. macOS), M2b-T01, M2b-T02 (same run). M2 completes after the owner's exit demo and real-machine checks.
- Active: M3-T06 UI. M2b-T03 to M2b-T06 code complete. Run 51166526417 on `cbfdff0` (M2b-T03) was green except macOS, cancelled by runner capacity. Run 51170483020 on `8624d55` (M2b-T04): five jobs green, macOS queued over 30 minutes, so M2b-T05 and M2b-T06 were pushed on top (that cancels it). Check the newest run (`https://api.github.com/repos/VinGuar/DeskOs/actions/runs?branch=main&per_page=3`). All six jobs green: flip M2b-T03 to M2b-T06 to `[x]` with the run id, then M2b is complete (exit: F13 AC met for notes, work items, jobs). macOS cancelled or queued: push the next commit for a fresh run.
- M2b-T04 (Ask UI): `packages/ui-core/src/shell/chat.tsx` (`useChat` controller shared by `ChatView` and `ChatPanel`, `ProposalCard`, `ConversationList`, `NoteSourceView`, helpers `hideProposalBlocks`, `answerParts`, `sentSummary`, `proposalEdits`), wired in `App.tsx` (Chat tab, Ask button, Ctrl/Cmd+J, Escape, palette "Ask" and `Ask: <text>`, `source` view, job form prefill, since removed). Client chat methods in `api/client.ts`. `EventStream` now takes several listeners per workspace (union of topics). Daemon `GET notes/one` in `apps/daemon/src/note-routes.ts`. e2e `apps/web/e2e/chat.spec.ts` with a `FakeChatModel` and a seeded `home/Budget.md` in the harness. DECISIONS.md "Ask UI (M2b-T04)".
- M2b-T03: `chat/proposals.ts` (`::: proposal <kind>` blocks parsed out of answers, edits), `chat/proposal-actions.ts` (`WorkspaceProposalActions`: plain note, work item, reply draft into the inbox, sent only after approval through `ConnectorHost.act`; re-watches after restart), `ChatEngine.acceptProposal` / `dismissProposal`, routes `POST chats/:id/messages/:mid/proposals/:pid/accept|dismiss`, `Vault.createPlain`, optional `replyTarget` on `ChatContextSource`, `redact/secrets.ts` (`redactSecrets`, applied to the question and to everything sent), testkit `INJECTION_CORPUS` (35 cases), `apps/daemon/src/chat-safety.test.ts` (routes, bypass hunt, corpus). DECISIONS.md "Ask proposals, redaction, and injection corpus (M2b-T03)".
- M2b-T01 (Ask chat engine): `packages/core/src/chat/` (`ChatModel`, `ClaudeCodeChatModel` with every tool off and fail-closed tool check, `ConversationStore` in `.deskos/chats/`, `ChatEngine`, prompt flattening with a random boundary). `FakeChatModel` in testkit. Workspace config `ai` (`enabled`, unset = off for employer; `chat_model`; `chat_timeout_ms`). `WorkspaceRuntime.chat`, routes in `apps/daemon/src/chat-routes.ts`, tests in `apps/daemon/src/chat.test.ts`. DECISIONS.md "Ask chat engine (M2b-T01)".
- Job queue honors the AI switch (commit after `2c2c2d8`): employer workspaces need `"ai": { "enabled": true }` to run agents. Tell the owner before the M2 exit demo.
- M2b-T02 (context sources): `chat/context.ts` (contract, `chat-context-source` point, query words, budget, citation parsing), `chat/sources.ts` (notes, work items, jobs), engine retrieval with per-source time limits, data sections in the prompt, `citations` on answers, route `GET chat/source`. DECISIONS.md "Ask context sources (M2b-T02)".
- CI: run 51157780623 failed on Windows from two test races; fixed in `fcb6b20` (chat cancel waits for the first `chat.delta`; job restart test waits for the session id). Run 51162811523 on `fcb6b20` all green.
- M2b-T05 (job chat): `JobManager` publishes `job.log` per log entry and logs request-changes feedback as `{ kind: "feedback" }`. `packages/ui-core/src/shell/job-chat.tsx` (`JobTranscript`, `transcriptItems`, `replyMode`) on the review screen holds the reply box and Stop; the shell appends `job.log` entries live. Harness agent sleeps 3 s after its message. DECISIONS.md "Job chat (M2b-T05)".
- M2b-T06: `packages/evals` (grounding cases, grader, runner over a real daemon, report, `pnpm eval`), CI test `packages/evals/src/ask-grounding.test.ts` with recorded answers, AC6 e2e over every view in `chat.spec.ts`. The owner has not run `pnpm eval` on the real model yet: ask them to (it uses their Claude login), then commit the report under `docs/evals/`. DECISIONS.md "Ask grounding evals (M2b-T06)".
- M3-T01 (layout resolver): `packages/core/src/modes/mode.ts` (mode schema, zones, `toOpenTarget`) and `modes/layout-resolver.ts` (`resolveLayout`, `orderMonitors`, `mapMonitor`, `zoneRect`), tests with `fast-check` properties. Committed after `ab64482`; push once run 51173384579 has a result. DECISIONS.md "Layout resolver (M3-T01)".
- M3-T05 (in progress): `packages/adapters/os-contract` (`osAdapterContract`), run by `os-fake/src/contract.test.ts` and `os-system/src/contract.test.ts`. Done when the platform adapters pass it on CI. DECISIONS.md "OsAdapter contract suite (M3-T05)".
- M3-T06 done so far: core `modes/activation.ts` (`activateMode`), `modes/capture.ts` (`captureLayout`), `modes/mode-store.ts` (`ModeStore`, `.deskos/modes.json`); `OsAdapter.listWindows` + `windowList`; daemon `desk-modes.ts` (`DeskModes`: list, save, remove, reorder, activate, capture, hotkey `sync`, `mode.activated` topic), `mode-routes.ts` (`GET/POST modes`, `PUT modes/order`, `DELETE modes/:id`, `POST modes/:id/activate`, `POST modes/capture`), workspace config `modes` (read-only), `Daemon.start({ os })`; tests `apps/daemon/src/modes.test.ts`, `os-fake/src/activation.test.ts` (F2 AC1). Client: `DaemonClient.modes/saveMode/reorderModes/deleteMode/activateMode/captureMode`, `DaemonError.detail`. DECISIONS.md "Modes (M3-T06)".
- M3-T06 UI plan (not started; write `packages/ui-core/src/shell/modes.tsx`): pure helpers (draft from mode and back, slug for id, `comboFromKey` using `KeyboardEvent.code`, normalized combo compare); `useModes` hook in App (list, desk, editor state, last activation, `mode.activated` from the stream for hotkey presses); Modes nav view: list (name, hotkey and its state, source tag, Activate, Edit or Copy for config modes, Delete with confirm), New mode, Save current layout (capture draft into the editor); editor (name, id, hotkey recorder input that stops propagation, groups: monitor, zone, opens by kind); activation report banner (role status) with per-item "Not supported on this OS" text; palette entries `Mode: <name>`; in-app hotkey fallback only when the hotkey is not bound globally. Then SSR tests, e2e with `FakeOsAdapter` in `apps/web/e2e/harness.ts`, axe.
- Next after M3-T06: M3-T07 checklist; M3-T02..T04 adapters need real machines for the final check. Owner still owes the M2 exit demo and real-machine checks.
- M2-T05 (post-run tests): `jobs/test-run.ts`, `util/resolve-command.ts` (Windows `.cmd` through `cmd.exe`, PATH only, metacharacters refused), workspace config `jobs.test_command`, job `test_command` (owner-only) and `test_run`, Tests section on review. DECISIONS.md "Post-run tests (M2-T05)".
- M2-T06 (approve): provider contract `deliveryModes` / `prepare` / `deliver` in `sandbox/sandbox.ts`; `JobManager.approve` submits `job.deliver`, delivery runs only inside `ApprovalGate.execute` from the approved params; pack-swe `merge` mode (fast-forward only). Routes `GET jobs/:id/delivery-modes`, `POST jobs/:id/approve` (202). Approval section on review. Open PR is deferred to M4 (spec deviation). DECISIONS.md "Approve and delivery (M2-T06)".
- Two other Claude sessions were open on this folder (one committed while this one was mid-task). Before committing, run `git status` and check that only your own files are staged.
- Owner must run the five real-machine checks in TESTING.md before M2 exit (three real-CLI, the exit demo, one Windows `pnpm test` through a job).
- macOS runners on GitHub are often capacity-limited: a cancelled or long-queued macOS job is infrastructure. Push the next commit to get a fresh run; never mark done without a macOS pass.
- Uncommitted work: none.

## Where things are (packages/core/src)
- `clock.ts`: `Clock` interface. All time goes through it. Tests use `FakeClock` from testkit.
- `storage/`: `writeFileAtomic` (temp + rename, Windows retry), `JsonStore` (one JSON file per id), `JsonlLog` (append-only, size and daily rotation).
- `vault/`: frontmatter parse/serialize, file naming, `NoteSchemaRegistry`, `Vault` (notes on disk, path guard).
- `search/`: `NoteIndex` (MiniSearch), `reconcileIndex`/`loadIndex`/`saveIndexSnapshot`, `VaultWatcher`.
- `entities/`: note schemas for the six core note types, `NoteRepository`, `Job` + `JobRepository`.
- `events/bus.ts`: `EventBus`, `defineTopic`, `WorkspaceBus` (`bus.forWorkspace(id)`). In-process, not persisted.
- `scheduler/triggers.ts`: `once`/`interval`/`daily` triggers, DST handling via `Intl`.
- `scheduler/scheduler.ts`: `Scheduler` (one per workspace, records at `.deskos/schedules/<id>.json`), `TaskHandler`, run markers for restart safety, `scheduler.*` topics. Design and guarantees: DECISIONS.md "Event bus and scheduler (M1-T03)".
- `util/keyed-lock.ts`: per-key async serialization, used by `JobRepository`, `Scheduler`, `ApprovalGate`.
- `util/canonical-json.ts`: `canonicalJson` (sorted keys, throws on non-JSON values), `sha256Json`.
- `audit/audit-log.ts`: `AuditLog` per workspace on `JsonlLog` (`.deskos/audit.jsonl`, daily + 10 MB rotation), key-based secret redaction of `data`.
- `approvals/approval-gate.ts`: `ApprovalGate` (submit/request/awaitDecision/cancel/execute/pause), `claimInbox()` hands out the only decide capability once. Design: DECISIONS.md "ApprovalGate and audit log (M1-T04)".
- `capabilities.ts`: `Capability` (`read`/`draft`/`act`), connector kind pattern.
- `packs/pack.ts`: `definePack` (manifest, features, vocabulary, reserved ids), `PackCatalog`.
- `packs/extension-points.ts`: `defineExtensionPoint`, `ExtensionRegistry`, core points `panelPoint`, `commandPoint`. Later tasks add their own points (sandbox provider, mode template, context provider, triage signal).
- `secrets/secret-store.ts`: `Keychain` interface, `SecretStore` (per workspace, AES-256-GCM sealed `.deskos/secrets.json`, key in keychain).
- `connectors/`: `Connector` contract and schemas, `ConnectorFailure`, `ConnectorHost` (only holder of connectors; tiers, health, audit, act via gate from the approval's own spec). Design: DECISIONS.md "Connectors and secrets (M1-T06)".
- `packages/adapters/keychain`: `OsKeychain` over `@napi-rs/keyring`. Real-store tests are opt-in (`DESKOS_TEST_OS_KEYCHAIN=1`).
- testkit also has `FakeKeychain` and `FakeConnector`.
- `packages/ui-core`: `DaemonClient`, `takeToken`, `EventStream`, palette model, `PanelRegistry` (+ `createDefaultPanelRegistry` with `core.text`), `App` and views, `styles.css`. React, class names only (CSP).
- `apps/web`: Vite entry (`src/main.tsx`), `e2e/harness.ts` (real daemon, fake keychain, control server on port+1 for seeding), `e2e/shell.spec.ts`.
- `packages/core/src/os/os-adapter.ts`: `OsAdapter`, `OsResult` (never throw for unsupported), `ResolvedMode`, `parseHotkey`. `packages/adapters/os-fake`: `FakeOsAdapter` (ordered call log, capability switches, `press`, `setMonitors`, `failNext`). `packages/adapters/os-system`: `SystemOsAdapter` (config dir per OS; desktop actions unsupported until M3).
- `packages/pack-hello`: throwaway test pack (vocabulary, panel, commands, note type, scheduled task, connector-gated approval act).
- `packages/ui-core/src/shell/jobs.tsx`: queue and review views (incl. Tests section). `apps/daemon/src/job-routes.ts`: job API.
- `packages/ui-core/src/shell/chat.tsx`: Ask UI. `apps/daemon/src/note-routes.ts`: read-only note view for citations.
- `packages/ui-core/src/shell/job-chat.tsx`: job transcript. `packages/evals`: SPEC 10.6 evals (Ask grounding), `pnpm eval`.
- `packages/core/src/jobs/test-run.ts` and `util/resolve-command.ts`: post-run tests and safe program lookup (Windows `.cmd`).
- `packages/pack-swe/src/worktree-provider.ts`: worktree create, diff, destroy, and delivery (`prepare`, `deliver`, `MERGE_MODE`).
- `packages/core/src/chat/`: Ask (F13), incl. proposals. `apps/daemon/src/chat-routes.ts`: chat API. `packages/testkit/src/fake-chat-model.ts`: `FakeChatModel`. `packages/testkit/src/injection/`: injection corpus.
- `packages/core/src/redact/secrets.ts`: `redactSecrets` (SPEC 9.6). Mutation tested; keep it at 85% or above.
- `packages/core/src/util/read-lines.ts`, `util/event-queue.ts`: shared by the agent runner and the chat model.
- `packages/core/src/jobs/`: `JobManager` (queue, limits, approvals to continue, restart recovery, kill switch), `job-states.ts` (transition table), `crash-child.fixture.ts` (child process for the kill test). `packages/core/src/agents/agent-runner.ts`: `ClaudeCodeRunner`.
- `packages/core/src/sandbox/sandbox.ts` and `util/run-process.ts`: sandbox contract and spawn helper. `packages/pack-swe`: git worktree provider (`deskos/<id>` branches under `<workspace>/.deskos/sandboxes/`).
- `apps/daemon`: `security.ts` (host, origin, bearer, subprotocol token, CSP), `server.ts` (`DaemonServer`: node:http + Hono + ws, routes under `/api`, `/ws`), `workspace-runtime.ts` (one workspace's core parts; holds the approval inbox), `daemon.ts` (config, token in keychain, runtimes, kill switch), `main.ts` (entry, user config dir). Design: DECISIONS.md "Daemon HTTP and WebSocket (M1-T07)".
- `packs/pack-host.ts`: `PackHost` per workspace. Features get a frozen `FeatureContext`; everything registered through it is undone on unload. Design: DECISIONS.md "Pack host (M1-T05)".
- `index.ts`: public exports. Add new modules here.
- `packages/testkit`: fake claude binary, `FakeClock`, fixtures, `makeTempDir` (returns a resolved path).
- `scripts/`: boundary, em dash, secret scan, env file checks, each with a test.

## How to verify
- `pnpm check` runs lint, typecheck, boundary, em dash, secret scan, and tests. `pnpm audit --audit-level high` must also be clean.
- A task is done only when CI is green on ubuntu, macOS, and Windows plus the gitleaks and audit jobs.

## Watching CI (no gh CLI on this machine)
- Public repo, so the REST API works unauthenticated (60 req/hr):
  - runs: `https://api.github.com/repos/VinGuar/DeskOs/actions/runs?head_sha=<sha>`
  - jobs: `.../actions/runs/<run id>/jobs`
  - failure messages: `.../check-runs/<job id>/annotations`
- Full logs need auth. For gitleaks failures, run the gitleaks release binary locally: `gitleaks git --redact .`.

## Gotchas that already bit us
- 2026-12-22: one local `pnpm check` had a vitest worker exit with 0xC0000409 (Windows native crash) in `apps/daemon/src/chat-safety.test.ts`; that file passed 3/3 alone and the rerun was green. If it recurs, look for a native addon or a child process killed mid-write.
- Boundary check bans domain words in `packages/core` and `packages/ui-core`, including in tests and variable names (`repo`, `commit`, `merge`, `branch`, `git`, `deploy`, `worktree`, `CI`). Use neutral words.
- No em dashes anywhere in the repo.
- Fake secrets in tests: build them from short string pieces. One long random-looking piece trips gitleaks `generic-api-key`.
- macOS temp dirs are under `/private/var`; compare resolved paths. `makeTempDir` already resolves.
- Windows: a folder cannot be renamed while a file inside is open (EPERM). Retry in tests.
- macOS: fs.watch (FSEvents) drops events for a moment after start. Real-fs watcher tests must wait for a live event first.
- Pushing while CI runs cancels the running run (workflow `cancel-in-progress`). Wait for a result before pushing again.
- `pnpm format` (Biome) rewrites `\uXXXX` escapes in strings to literal characters. Harmless. It sometimes needs two passes to settle; run it until "No fixes applied".
- `exactOptionalPropertyTypes` is on: pass optional options with a conditional spread, not `key: maybeUndefined`.
- Scheduler tests mix the fake clock (scheduler time) with real fs. Pattern: `await clock.tick(ms); await s.idle();`. For blocked handlers use `until(cond)` (real-time poll) and wait for the marker on disk, not `s.running`, before simulating a crash.
- Biome turns `
` escapes inside template literals into raw line breaks, which JS then reads as `
`. Build protocol line breaks with `String.fromCharCode(13, 10)` (see `apps/daemon/src/server.ts`).
- Interval triggers with no `anchor` fire at creation. Tests that count runs per tick must anchor them.
- gitleaks `generic-api-key` flags base64 test constants too (the RFC 6455 nonce). Encode such values at runtime. To check locally, download the gitleaks release zip into the scratchpad, verify it against the release checksums, run `gitleaks git --redact .`.
- React SSR splits adjacent text nodes with comment markers; render sentences built from values as one template string.
- PowerShell shows pnpm stderr as `NativeCommandError` noise. Check the real output and exit code.
- pnpm warns about a core/testkit workspace cycle. Expected, see DECISIONS.md.
- The pre-commit hook runs the secret scan on staged files; it prints `scan-secrets: ok` on commit.

- Python `open(..., 'w')` on Windows writes CRLF. Use `newline=''` or run `pnpm format` after; lint fails on CRLF.
- Do not poll job records from tests at high rate without the guarded read path: on Windows an open reader makes the atomic rename fail. Wait on `job.state` bus events.
- ui-core tests count as `packages/ui-core` for the boundary check: no domain words even in test labels (use neutral words like "Workbench").
- Tests that wait on real disk writes: poll a condition, never a fixed short sleep (a 10 ms sleep flaked under load in session 4). Windows CI can take seconds to start a child process: give spawn waits about 10 s and assert the condition before going on.
- `pnpm -s typecheck` can hide a failing package; run `pnpm typecheck` or `pnpm check` and read the exit code.
- Windows: Node will not spawn `.cmd` / `.bat` without a shell (EINVAL). Use `resolveCommand` before `runProcess` for any owner-supplied program.
- The Ask system prompt must not contain `" % ! ^ & | < >` (a test checks). Proposal syntax was chosen around that.
- The palette always lists `Ask: <typed text>` last, so "No matching commands." no longer shows once something is typed.
- `EventStream.subscribe` adds a listener; it no longer replaces the workspace's earlier one. The daemon still keeps one subscription per workspace per socket (the client sends the union).
- Redaction tests: assert exact output (`before [redacted] after`), not `not.toContain(secret)`: partial matches pass the weak check (Stryker found it).

## Open questions for the owner
- Repo is public; plan default was private. Keep public?
- Move the repo out of OneDrive? (OneDrive can lock files.)
