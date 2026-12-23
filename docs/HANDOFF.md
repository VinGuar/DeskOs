# Handoff
Last updated: 2026-12-22, Claude Code session 8, after: M3-T06 Modes UI finished and checked locally, committing and pushing. Next: CI for that commit, then M3-T07, then the platform adapters.

Short "resume here" file. Rewrite it after every finished step (code pushed, CI result in, task flipped, blocker hit), not just at session end. History goes in PROGRESS.md, rationale in DECISIONS.md.

## Resume here
- Read CLAUDE.md, then this file. The owner talks casually and wants things done, not options. Ask only when blocked. Standing instruction (2026-12-22): keep going with the whole project; show the app in the browser at stopping points (open it yourself with `Start-Process`).
- Just done: the UI redesign the owner asked for (`e8f7b64`, DECISIONS.md "UI redesign (owner's request)"), then M3-T06's UI (DECISIONS.md "Modes UI (M3-T06)"). Local: `pnpm check` green (1208 tests, 2 skipped), `pnpm test:e2e` 20/20.
- Next: check CI for the Modes commit (all six green: flip M3-T06 to `[x]`), then M3-T07, then M3-T03 (Windows, verifiable on this machine), then M3-T02 and M3-T04. Plans below.
- CI: `https://api.github.com/repos/VinGuar/DeskOs/actions/runs?branch=main&per_page=3`, then `.../runs/<id>/jobs`. Run 51188170916 on `536eb40` was green on all six jobs including macOS, so M2b-T03..T06 and M3-T01 are `[x]` and the M2 and M2b exits are recorded as met in TASKS.md. Run 51199137452 on `e8f7b64` (redesign): five green, macOS cancelled (capacity).
- Owner still owes: install the standalone `claude` CLI on PATH (only the VS Code extension copy exists: `C:\Users\bosto\.vscode\extensions\anthropic.claude-code-2.1.355-win32-x64\resources\native-binary\claude.exe`), run `pnpm eval` again (the Ask prompt changed in session 8; commit the report under `docs/evals/`), and a mac run of the checks when M3 needs one.
- Other Claude sessions sometimes work in this folder. Before committing, run `git status` and stage only your own files.

## What the app does now (owner's view)
- Left sidebar: workspace switcher, New chat, the views (Home, Jobs (the pack's plural, "Agent runs" with pack-swe), Approvals, Audit log; counts show what needs the owner), the Chats list, and a footer: Ask (Ctrl+J), Commands (Ctrl+K), Pause automation, the Live status, theme (System, Light, Dark).
- Home is the assistant: the conversation in a reading column with the message box at the bottom, starter questions when empty, and on windows over 1100 px a right column with the jobs and pack panels. Answers render markdown; citation numbers open their source.
- "Agent" switch in the message box: on, the reply is one fully written job card; Start runs it in a sandbox, Edit changes it, Dismiss drops it. Off, it is conversation. The switch resets after each send.
- Job page: header (back, title, state, cost of budget, model, updated), a status card that says what is happening and holds the decision (Approve with a delivery mode, Reject, Request changes, Stop, Resume, Discard; destructive ones confirm inline), then tabs: Conversation (transcript with tool steps as sentences in collapsible groups, and the message box), Changes (files and patch), Details (summary, tests, facts, instructions, event log). A message sent while the agent works waits for the run to end; in review a message asks for changes.
- Approve on a job page puts a request in Approvals; nothing lands until it is approved there.
- Modes view: each mode opens apps, folders, web pages, terminals, or DeskOS views on a screen and in a position; Open, a hotkey, or the palette (`Mode: <name>`) runs it, and the result says what opened and what is not supported on this OS. Config modes are read only (Copy makes an editable one). On this machine every desk action reports "not supported" until M3-T03 lands, because `SystemOsAdapter` reports no capabilities.
- Agents can read, search, and edit files in their sandbox but cannot run commands (`--permission-mode acceptEdits`, no allowed Bash). DeskOS runs the workspace's `jobs.test_command` after the agent stops. The Ask prompt tells the model this, so job cards no longer ask agents to run tests.

## UI map (`packages/ui-core/src`)
- `shell/App.tsx`: state, routing (`View = NavView | "source"`), live updates, palette commands, layout: `div.dk-app` = `Sidebar` + `div.dk-content` (banners, `main.dk-main`, which gets `data-layout="fill"` on Home), then `ChatPanel` and the palette.
- `shell/sidebar.tsx`: `Sidebar`, `NavView` (`"home" | "jobs" | "approvals" | "audit"`), `Theme`. To add a view: extend `NavView`, add its nav item and "Go to" command in App.tsx, render it in `main`.
- `shell/ui.tsx`: shared parts: `PageHeader`, `StatusDot`, `JobState`, `EmptyState`, `Spinner`, `Tabs`/`TabPanel` (ids `${id}-tab-${tab}`, panel `${id}-panel`). `shell/icons.tsx`: `Icon` (16 px line icons as inline SVG; add names to `IconName`), `Logo`.
- `shell/modes.tsx`: Modes: pure helpers (zones, open lines, hotkey reading and normalizing, drafts, checks), `useModes`, `ModesView`, `ModeEditor`, `HotkeyRecorder`, `ModeBanner`. Zone fractions are a copy of core's `ZONES`: keep them in step.
- `shell/home.tsx` (Home), `shell/chat.tsx` (`useChat`, `ChatThread` with the composer, `ProposalCard`, `ChatPanel`, `NoteSourceView`), `shell/jobs.tsx` (`JobsView`, `JobPage`, status card, tabs, `DiffView`), `shell/job-chat.tsx` (`transcriptItems`, `JobTranscript`, `JobConversation`), `shell/job-state.ts` (state labels, tones, which actions apply), `shell/steps.ts` (tool call to sentence), `shell/markdown.tsx` (safe renderer: React elements only, links not followed), `shell/format.ts` (times, money, counts), `shell/views.tsx` (`NoToken`, `PanelGrid`, `ApprovalsList`, `AuditTable`, `CommandPaletteView`).
- `styles.css`: tokens first (`--dk-*`, each color written once with `light-dark()`; `color-scheme` follows the OS unless `data-theme` on the root picks light or dark), then one block per component, every class prefixed `dk-`. The CSP forbids inline styles: use classes and data attributes.
- Tests: SSR with `renderToString` in `shell/*.test.tsx`. Playwright finds things by role and name: regions "Home", "Conversation", "Status", "Tests", "Agent summary", "Event log", "Source", "Jobs" (exact, the list page), "Audit log", "Modes", "New mode" / "Edit mode" / "New mode from this desk" (the editor), "Suggestion: <Kind>: <title>"; status "Result" (a mode's result); complementary "Jobs" (Home's column) and "Ask panel"; navigation "Views" and "Chats"; the job composer field is labeled "Message the agent".

## M3 plan from here
- M3-T07 (docs only): fill the real-machine checklist in TESTING.md (the "Filled in M3-T07" section). Per OS: monitors listed right (count, primary, work area without the taskbar or dock, scaling 100/125/150%); each open kind (app, app with a file, web page, folder, terminal, DeskOS view); every zone family on one and two screens; one screen with virtual desktops; a hotkey from another app; a hotkey another app holds (reported as failed, not fatal); Open twice does not duplicate (F2 AC4); Save current layout round trip; a monitor unplugged while the daemon runs; daemon restart rebinds hotkeys; "not supported" shown for what the adapter cannot do.
- M3-T03 `os-windows` (proposal, verify before building): one long-lived Windows PowerShell 5.1 helper process (ships with Windows 10 and 11, so no npm addition) that compiles a small C# class once with `Add-Type` and talks JSON lines over stdin and stdout. Monitors: `EnumDisplayMonitors` and `GetMonitorInfo` (work area), per-monitor DPI. Windows: `EnumWindows`, `GetWindowRect` or DWM extended frame bounds, owning process. Open: `ShellExecute` or `Start-Process`, then find the new top-level window of that process and `SetWindowPos` it. Hotkeys: `RegisterHotKey` on a message-only window on the helper's own thread, each press written as a line. Virtual desktops: the documented `IVirtualDesktopManager` cannot create or switch desktops, so report `virtualDesktops: false` at first (extra layout screens share the real ones, with a note). Spawn with argument arrays (`-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command -`), never a shell string. Add it to `os-system`'s contract test; the contract suite is safe on a real desk. Then run the M3-T07 Windows checklist on this machine.
- M3-T02 `os-mac` and M3-T04 `os-linux`: research first (record sources in DECISIONS.md "Verified external facts"). Likely paths: mac through a JXA (`osascript -l JavaScript`) helper with Accessibility permission for windows, `open` for apps; global hotkeys need an event tap or a native helper. Linux X11 through `wmctrl` and `xdotool` when installed, Wayland mostly unsupported (report it). Both need the owner's machines for the final check.

## Showing the owner the app (demo)
- Session 7's demo lives in `C:\Users\bosto\AppData\Local\Temp\claude\s\810487211078\scratchpad` (may be cleaned): `deskos-home\config.json` (workspace `demo`, `packs: ["swe"]`, `jobs.test_command: ["npm","test"]`, path `...\scratchpad\demo-project`, a small git project). To recreate anywhere: a folder with `config.json` like that (RUNBOOK "Running the app") and a git project.
- Run it: `pnpm build`, then start the daemon with `DESKOS_HOME=<that folder>`, `DESKOS_KEYCHAIN_SERVICE=deskos-demo`, the claude CLI folder first on PATH, and `pnpm --filter @deskos/daemon start -- --port 47900`. In a terminal it prints `Open: http://127.0.0.1:47900/#token=...`. Run in the background it prints no token: read it from the keychain (service `deskos-demo`, account `daemon:token`) with `OsKeychain` from `packages/adapters/keychain` (session 7's script: `...\810487211078\scratchpad\token.ts`), then open the link with `Start-Process`.
- Restart it after every UI change (`pnpm build` first). Stopping the background task does not kill the node child: find the pid on port 47900 (`Get-NetTCPConnection -LocalPort 47900`) and stop it.
- Screenshots: a throwaway Playwright script (chromium from `@playwright/test`, `page.goto` with the token link, `page.screenshot`) run from `apps/web` works well for checking every view in both themes. Keep it in the scratchpad, never commit it.

## Where things are
- `packages/core/src`: `clock.ts`; `storage/` (atomic write, `JsonStore`, `JsonlLog`); `vault/`; `search/`; `entities/` (notes, `Job`, `pending_messages`); `events/bus.ts`; `scheduler/`; `util/` (`KeyedLock`, `canonicalJson`, `resolveCommand`, `runProcess`, `readLines`); `audit/`; `approvals/approval-gate.ts`; `packs/`; `secrets/`; `connectors/`; `os/os-adapter.ts`; `modes/` (mode, layout resolver, activation, capture, store); `jobs/` (`JobManager` with `say`, `job-states.ts`, `test-run.ts`); `agents/agent-runner.ts` (`ClaudeCodeRunner`, `--setting-sources ""`); `sandbox/sandbox.ts`; `chat/` (engine, prompt with `CHAT_JOB_MODE`/`CHAT_TALK_MODE`, proposals, proposal actions with `startJob`, context sources, conversation store); `redact/secrets.ts`; `index.ts` exports.
- `packages/ui-core/src`: `api/client.ts` (`DaemonClient`), `api/event-stream.ts`, `palette/`, `panels/registry.ts`, `shell/` (see the UI map), `styles.css`.
- `apps/daemon/src`: `server.ts`, `security.ts`, `daemon.ts`, `main.ts`, `workspace-runtime.ts` (incl. `startJob` default provider: config `jobs.default_provider`, else pack sandbox when the folder has `.git`, else scratch), routes `job-routes.ts` (incl. `POST jobs/:id/say`), `chat-routes.ts`, `note-routes.ts`, `mode-routes.ts`, `desk-modes.ts`.
- `apps/web`: Vite entry `src/main.tsx`; e2e in `e2e/` (`harness.ts` runs a real daemon with a fake agent, `FakeChatModel`, and a `FakeOsAdapter` desk with two screens and three windows; it spots job mode by `they want this request done by an agent` in the system prompt. Its control server on port+1: `POST /seed` (an approval), `POST /press?combo=` (a hotkey), `GET /desk` (calls and bound hotkeys), `POST /desk?place=0|1` (placement off or on). Specs run in one daemon, alphabetically: `chat`, `home`, `modes`, `queue`, `shell`; `home` must stay before `queue`).
- Packs: `packages/pack-swe` (worktree sandbox, delivery with a per-repository lock), `packages/pack-hello` (test pack). Adapters: `packages/adapters/{keychain,os-contract,os-fake,os-system}`. `packages/testkit`: fake claude, `FakeClock`, `FakeChatModel`, `FakeKeychain`, `FakeConnector`, injection corpus. `packages/evals`: Ask grounding evals. `scripts/`: boundary, em dash, secret scan, env checks.

## How to verify
- `pnpm check` (lint, typecheck, boundary, em dash, secret scan, tests) and `pnpm test:e2e` (Playwright, builds the web UI). `pnpm audit --audit-level high` must be clean.
- Done means green on ubuntu, macOS, and Windows plus gitleaks, audit, and e2e jobs.

## Watching CI (no gh CLI on this machine)
- Public repo, REST API works unauthenticated (60 req/hr): runs `.../actions/runs?head_sha=<sha>`, jobs `.../actions/runs/<id>/jobs`, failure text `.../check-runs/<job id>/annotations`. Full logs need auth.
- Pushing while CI runs cancels the running run. Wait for a result before pushing again when you need that result. A cancelled or long-queued macOS job is runner capacity: push the next commit for a fresh run.

## Gotchas that already bit us
- Boundary check bans `repo`, `commit`, `merge`, `branch`, `git`, `deploy`, `worktree`, `CI` in `packages/core` and `packages/ui-core`, including tests, comments, and test labels. Use neutral words ("Workbench").
- No em dashes anywhere. Fake secrets in tests: build from short pieces at runtime (gitleaks flags long random-looking strings, base64 too).
- `exactOptionalPropertyTypes`: pass optional options with a conditional spread.
- Python `open(..., 'w')` on Windows writes CRLF: use `newline=''`. Biome needs LF. PowerShell 5.1 `Set-Content -Encoding utf8` adds a BOM: edit with Python or the editor tools.
- React SSR splits adjacent text nodes with comment markers: build sentences as one template string. The markdown renderer merges neighboring text pieces for the same reason.
- Biome: a `biome-ignore` comment covers the next line only. Put it right above the line the finding points at: before the element for a rule about the element, right above `key={i}` inside the props for `noArrayIndexKey`. `[^]` in a regex fails `noEmptyCharacterClassInRegex`: write `[\s\S]`.
- Accessible names: Playwright's `getByLabel` also matches a container's `aria-label`, so a form must not share its field's label. A nav button's name must not include its count: the count's screen reader text sits outside the button, linked with `aria-describedby`.
- Windows: no `.cmd` spawn without a shell (use `resolveCommand`); a folder cannot be renamed while a file in it is open; reads make atomic renames fail, so wait on bus events, never poll job files fast. Give child-process waits about 10 s.
- macOS: temp dirs under `/private/var` (compare resolved paths); fs.watch drops events right after start.
- Local full runs sometimes kill a vitest worker (0xC0000409) or slow a process test past a short timeout; rerun the file alone before chasing it.
- Ask system prompt must not contain `" % ! ^ & | < >` (a test checks). Changing it changes the eval prompt version.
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
