# Handoff
Last updated: 2026-12-22, Claude Code session 5, after: M2-T05 post-run tests pushed, CI pending.

Short "resume here" file. Rewrite it after every finished step (code pushed, CI result in, task flipped, blocker hit), not just at session end. Keep it under about 100 lines: history goes in PROGRESS.md, rationale in DECISIONS.md.

## Resume here
- Done so far: M0, M1 (run 46742527891), SPEC 10.2 coverage and mutation testing, M2-T01 to M2-T03 (run 51139642322 on `319a3ab`, all six jobs green incl. macOS).
- Active task: M2-T05 post-run tests, all code pushed (see `git log`). Green locally on Windows: `pnpm check`, coverage floors, e2e 10/10, audit. Next step: check the CI run for the latest commit; when all six jobs are green, flip M2-T05 to `[x]` with the run id. Commit `1f3844f` (a docs-only message) accidentally holds an early half of M2-T05 from a parallel session; its CI run may fail, which is expected; judge by the newest commit.
- M2-T04 done: run 51144118727 on `d6e43cd`, all six jobs green.
- What M2-T05 added: `packages/core/src/jobs/test-run.ts` (`runTests`, never throws), `util/resolve-command.ts` (PATH/PATHEXT lookup, Windows `.cmd` via `cmd.exe` with refused metacharacters), `runProcess` `keep: "tail"` and `windowsVerbatimArguments`, `sandboxEnv` in `agents/agent-runner.ts`. Job record: `test_command` (owner-only override, `[]` = none), `test_run` (summary); log entries `test_started` / `test_finished` (output tail). `JobManager` options `testCommand`, `testTimeoutMs`, `testEnv`. Daemon: workspace config `jobs.test_command` / `jobs.test_timeout_ms`, `GET /workspaces/:ws/job-defaults`, `test_command` on create. UI: form field plus "Run no tests", Tests section on review. Design: DECISIONS.md "Post-run tests (M2-T05)".
- Then: M2-T06 approve path (merge or PR) behind the gate, then M2 exit demo.
- Two other Claude sessions were open on this folder (one committed while this one was mid-task). Before committing, run `git status` and check that only your own files are staged.
- After M2: new milestone M2b, Ask chat basics (SPEC F13, added 2026-12-22 at the owner's request; DECISIONS.md "Ask chat added to the spec (F13)"). Chat view plus a panel over any view, read and draft only, plus a job chat transcript.
- Owner must run the four real-machine checks in TESTING.md before M2 exit (three real-CLI, one Windows `pnpm test` through a job).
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
- `packages/core/src/jobs/test-run.ts` and `util/resolve-command.ts`: post-run tests and safe program lookup (Windows `.cmd`).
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
- Tests that wait on real disk writes: poll a condition, never a fixed short sleep (a 10 ms sleep flaked under load in session 4).
- Windows: Node will not spawn `.cmd` / `.bat` without a shell (EINVAL). Use `resolveCommand` before `runProcess` for any owner-supplied program.

## Open questions for the owner
- Repo is public; plan default was private. Keep public?
- Move the repo out of OneDrive? (OneDrive can lock files.)
