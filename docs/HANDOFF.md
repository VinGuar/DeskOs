# Handoff
Last updated: 2026-12-22, Claude Code session 7, after: Home assistant pushed (`3635ee6`), docs rewritten for a cold start. Next: the UI redesign the owner asked for (plan below).

Short "resume here" file. Rewrite it after every finished step (code pushed, CI result in, task flipped, blocker hit), not just at session end. History goes in PROGRESS.md, rationale in DECISIONS.md.

## Resume here
- Read CLAUDE.md, then this file. The owner talks casually and wants things done, not options. Ask only when blocked.
- Active: UI redesign (owner, 2026-12-22: "make it look better, cleaner, and easier to use, and better organized so it's intuitive and easy"). Not a TASKS.md item. Plan and status in "UI redesign" below. Log it in DECISIONS.md when done.
- After that: M3-T06 Modes UI (plan below), then M3-T07, then M3-T02..T04 (need real machines for the final check).
- CI: check `https://api.github.com/repos/VinGuar/DeskOs/actions/runs?branch=main&per_page=3`, then `.../runs/<id>/jobs`. The last code commit is `3635ee6`; the commits after it are docs only, so the newest run covers the same code. Its run was queued at handoff (the docs pushes cancelled the earlier runs). Run 51179259014 on `8d06e36`: five jobs green, macOS cancelled (runner capacity, not a failure).
- Demo daemon from session 7 may still be running on port 47900 with the pre-redesign UI. Restart it after the redesign (see "Showing the owner the app").
- Flip to `[x]` only after one run is green on all six jobs including macOS: M2b-T03..T06, M3-T01 (code done, `[~]`). M2 exit also waits on that. A cancelled or long-queued macOS job is infrastructure: push the next commit for a fresh run.
- Owner still owes: install the standalone `claude` CLI on PATH (only the VS Code extension copy exists: `C:\Users\bosto\.vscode\extensions\anthropic.claude-code-2.1.355-win32-x64\resources\native-binary\claude.exe`), run `pnpm eval` (commit the report under `docs/evals/`), and a mac run of the checks when M3 needs one.
- Other Claude sessions sometimes work in this folder. Before committing, run `git status` and stage only your own files.
- Uncommitted work: none.

## What the app does now (owner's view)
- Home is the assistant (Ask). Typing a question gets an answer with citations. The "Make this a job" box next to Send makes the reply one fully written job card; Start runs it in a sandbox. Unchecked, it is plain conversation and never makes jobs.
- A started job is talked to only on its own page (job chat). Messages sent while it works wait and reach the agent when its current run ends, in the same session. In review, a message asks for changes.
- Approve on a job page puts a request in Approvals; nothing lands until it is approved there. Approvals and Audit log have their own views. Ctrl+J opens the Ask panel over any view, Ctrl+K the command palette.
- Agents can read, search, and edit files in their sandbox but cannot run commands (`--permission-mode acceptEdits`, no allowed Bash). DeskOS runs the workspace's `jobs.test_command` after the agent stops. A job that says "run the tests" will show its command as blocked; the Tests result is DeskOS's own run.

## UI redesign (active)
Owner's screenshots showed: raw JSON tool steps, markdown shown as `**text**`, lopsided chat layout with big gaps, one long job page, inconsistent labels. Plan:
1. Shell: left rail (SPEC 6) with nav (Home, Jobs (pack plural), Approvals, Audit log) and the conversation list; slim top bar (brand, workspace switcher, Commands, Ask, Live, Pause). Drop the separate Chat view: Home is the Chat placement (SPEC F13 "two placements" still holds with the panel). Keep the panel on every view (F13 AC6).
2. Home: center thread in a reading column with the composer pinned at the bottom; right column with "Your jobs" and pack panels. Empty state with starter prompts.
3. Safe markdown renderer (`shell/markdown.tsx`): React elements only, no HTML, links shown as text, citations inline. Used for answers, agent messages, summaries, instructions, notes.
4. Job page: header (back, title, state, cost), status card with the decision (Approve, Reject, Stop, Resume, Discard), tabs Conversation / Changes / Details. Readable tool steps ("Read src/a.js", "Run npm test: blocked"), grouped.
5. Jobs list, Approvals, Audit log: page headers, cleaner tables and cards. New palette and design tokens (spacing scale, light and dark).
6. Assistant job prompt says agents cannot run commands, so job cards stop asking them to.
Then: update unit tests and e2e (they use region names, tab clicks), `pnpm check`, `pnpm test:e2e`, rebuild and restart the demo.

## Showing the owner the app (demo)
- This session's demo lives in `C:\Users\bosto\AppData\Local\Temp\claude\s\810487211078\scratchpad` (may be cleaned): `deskos-home\config.json` (workspace `demo`, `packs: ["swe"]`, `jobs.test_command: ["npm","test"]`, path `...\scratchpad\demo-project`, a small git repo). To recreate anywhere: make a folder with `config.json` like that (see RUNBOOK "Running the app") and a git project.
- Run it: `pnpm build`, then start the daemon with `DESKOS_HOME=<that folder>`, `DESKOS_KEYCHAIN_SERVICE=deskos-demo`, the claude CLI on PATH, and `pnpm --filter @deskos/daemon start -- --port 47900`. In a terminal it prints `Open: http://127.0.0.1:47900/#token=...`. Run in the background, it prints no token: read it from the keychain (service `deskos-demo`, account `daemon:token`) with `OsKeychain` from `packages/adapters/keychain`, then open the link with `Start-Process`.
- Restart it after every UI change (`pnpm build` first). Stopping the background task does not kill the node child: find the pid on port 47900 (`Get-NetTCPConnection -LocalPort 47900`) and stop it.

## M3-T06 Modes UI plan (not started)
- Backend is done: core `modes/activation.ts`, `modes/capture.ts`, `modes/mode-store.ts` (`.deskos/modes.json`); daemon `desk-modes.ts`, `mode-routes.ts`; client `modes/saveMode/reorderModes/deleteMode/activateMode/captureMode`. DECISIONS.md "Modes (M3-T06)".
- Write `packages/ui-core/src/shell/modes.tsx`: pure helpers (draft from mode and back, slug for id, `comboFromKey` using `KeyboardEvent.code`, normalized combo compare); `useModes` hook in App (list, editor state, last activation, `mode.activated` from the stream); Modes nav view: list (name, hotkey and its state, source tag, Activate, Edit or Copy for config modes, Delete with confirm), New mode, Save current layout (capture into the editor); editor (name, id, hotkey recorder that stops propagation, groups: monitor, zone, opens by kind); activation report (role status) with per-item "Not supported on this OS"; palette entries `Mode: <name>`. Then SSR tests, e2e with `FakeOsAdapter` in `apps/web/e2e/harness.ts`.

## Where things are
- `packages/core/src`: `clock.ts`; `storage/` (atomic write, `JsonStore`, `JsonlLog`); `vault/`; `search/`; `entities/` (notes, `Job`, `pending_messages`); `events/bus.ts`; `scheduler/`; `util/` (`KeyedLock`, `canonicalJson`, `resolveCommand`, `runProcess`, `readLines`); `audit/`; `approvals/approval-gate.ts`; `packs/`; `secrets/`; `connectors/`; `os/os-adapter.ts`; `modes/` (mode, layout resolver, activation, capture, store); `jobs/` (`JobManager` with `say`, `job-states.ts`, `test-run.ts`); `agents/agent-runner.ts` (`ClaudeCodeRunner`, `--setting-sources ""`); `sandbox/sandbox.ts`; `chat/` (engine, prompt with `CHAT_JOB_MODE`/`CHAT_TALK_MODE`, proposals, proposal actions with `startJob`, context sources, conversation store); `redact/secrets.ts`; `index.ts` exports.
- `packages/ui-core/src`: `api/client.ts` (`DaemonClient`), `api/event-stream.ts`, `palette/`, `panels/registry.ts`, `shell/App.tsx` (state, routing, live updates), `shell/home.tsx` (Home), `shell/chat.tsx` (`useChat`, thread, composer, proposal cards, panel, note view), `shell/jobs.tsx` (jobs list, job page, tests, approve, diff), `shell/job-chat.tsx` (transcript), `shell/views.tsx` (panels, approvals, audit, palette), `styles.css` (class names only: CSP forbids inline styles).
- `apps/daemon/src`: `server.ts`, `security.ts`, `daemon.ts`, `main.ts`, `workspace-runtime.ts` (incl. `startJob` default provider: config `jobs.default_provider`, else pack sandbox when the folder has `.git`, else scratch), routes `job-routes.ts` (incl. `POST jobs/:id/say`), `chat-routes.ts`, `note-routes.ts`, `mode-routes.ts`, `desk-modes.ts`.
- `apps/web`: Vite entry `src/main.tsx`; e2e in `e2e/` (`harness.ts` runs a real daemon with a fake agent and `FakeChatModel`; specs run in one daemon, alphabetically: `chat`, `home`, `queue`, `shell`. `home` must stay before `queue`).
- Packs: `packages/pack-swe` (worktree sandbox, delivery with a per-repository lock), `packages/pack-hello` (test pack). Adapters: `packages/adapters/{keychain,os-contract,os-fake,os-system}`. `packages/testkit`: fake claude, `FakeClock`, `FakeChatModel`, `FakeKeychain`, `FakeConnector`, injection corpus. `packages/evals`: Ask grounding evals. `scripts/`: boundary, em dash, secret scan, env checks.

## How to verify
- `pnpm check` (lint, typecheck, boundary, em dash, secret scan, tests) and `pnpm test:e2e` (Playwright, builds the web UI). `pnpm audit --audit-level high` must be clean.
- Done means green on ubuntu, macOS, and Windows plus gitleaks, audit, and e2e jobs.

## Watching CI (no gh CLI on this machine)
- Public repo, REST API works unauthenticated (60 req/hr): runs `.../actions/runs?head_sha=<sha>`, jobs `.../actions/runs/<id>/jobs`, failure text `.../check-runs/<job id>/annotations`. Full logs need auth.
- Pushing while CI runs cancels the running run. Wait for a result before pushing again when you need that result.

## Gotchas that already bit us
- Boundary check bans `repo`, `commit`, `merge`, `branch`, `git`, `deploy`, `worktree`, `CI` in `packages/core` and `packages/ui-core`, including tests, comments, and test labels. Use neutral words ("Workbench").
- No em dashes anywhere. Fake secrets in tests: build from short pieces at runtime (gitleaks flags long random-looking strings, base64 too).
- `exactOptionalPropertyTypes`: pass optional options with a conditional spread.
- Python `open(..., 'w')` on Windows writes CRLF: use `newline=''`. Biome needs LF.
- React SSR splits adjacent text nodes with comment markers: build sentences as one template string.
- Windows: no `.cmd` spawn without a shell (use `resolveCommand`); a folder cannot be renamed while a file in it is open; reads make atomic renames fail, so wait on bus events, never poll job files fast. Give child-process waits about 10 s.
- macOS: temp dirs under `/private/var` (compare resolved paths); fs.watch drops events right after start.
- One local `pnpm check` once had a vitest worker die with 0xC0000409 in `chat-safety.test.ts`; rerun was green.
- Ask system prompt must not contain `" % ! ^ & | < >` (a test checks).
- The palette always lists `Ask: <typed text>` last.
- `EventStream.subscribe` adds a listener; the client sends the union of topics.
- Redaction tests assert exact output, not `not.toContain(secret)`.
- `pnpm -s typecheck` can hide a failing package: read the exit code.
- PowerShell shows pnpm stderr as `NativeCommandError` noise; check the real exit code.
- `pnpm format` (Biome) may need two passes to settle; it rewrites `\uXXXX` escapes to literal characters. Biome also turns escaped line breaks inside template literals into raw ones: build protocol line breaks with `String.fromCharCode(13, 10)`.
- Scheduler tests: `await clock.tick(ms); await s.idle();`; for blocked handlers poll a real-time condition and wait for the marker on disk. Interval triggers with no `anchor` fire at creation.
- Tests that wait on disk writes or processes poll a condition, never a short fixed sleep.
- gitleaks locally: download the release zip into the scratchpad, verify its checksum, run `gitleaks git --redact .`.
- Expected noise: pnpm warns about the core/testkit workspace cycle; the pre-commit hook prints `scan-secrets: ok`.

## Open questions for the owner
- Repo is public; plan default was private. Keep public?
- Move the repo out of OneDrive? (OneDrive can lock files.)
