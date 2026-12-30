# Progress (last updated: 2026-12-30, M5-T06 part 1 done)

## Status
- Current milestone: M5 (T01 done: part 1, the context provider contract and core's providers, part 2a, repository and job facts, and part 2b, the linked pull request with its reviews, checks, and unresolved comments, done; part 3a, terminal history with its redaction, done; part 3b-1, the recorder and the wrapper, done; part 3b-2, lines for shell profiles, done; T02 under way: part 1, the snapshot engine, in core and run by the daemon, part 2a, the brief from facts alone with its routes, part 2b, the brief in the app, part 2c, restore with the matching mode, part 3a, the AI summary with its citation checker in core, and part 3b-1, summaries kept and served by the daemon, and part 3b-2, the summary on the brief page, done; T02 done; T03: all parts built, the daemon serves the list; T04 done: part 1, ranking with reasons, part 2, feedback, part 3a, the AI pass in core, part 3b, suggestions in the daemon, and part 3c, using a reply through Approvals, and part 4, failing checks as a signal from the SWE pack, done; T05, the triage UI, done; T06, meeting to agents, is next). M4 waits only on the owner's recordings (M4-T08). M4 in detail: (T01, the GitHub connector, done except for a try with the owner's token; T02, Google, under way: sign-in and reading calendar events done, the calendar feed and file connector done and configurable, Gmail done and configurable, Google Docs done and configurable, documents from a local folder done and configurable, mail from an import folder done and configurable, paste-in for email and chat done with its UI; T02 done, not tried against Google; T03, Slack, done and configurable, not tried with a token; T04, Microsoft Graph, done and configurable, not tried with an account; T05, the MCP bridge, done and configurable, not tried with a third-party server; T06, drafts, under way: GitHub comments done, off by default; Approvals show what cannot be sent and what did not go through; the act that opens a pull request done, off by default, and pushing a job's branch as a delivery mode, neither turned on in the daemon yet). All M3 tasks are done (run 51239600065 green on all six jobs); the M3 exit waits on the owner trying modes on a real Mac and a real Windows machine. M2 and M2b done: run 51188170916 green on all six jobs including macOS. The M2 exit demo and real-machine checks ran on Windows in session 7 (TESTING.md, all pass after four fixes).
- Owner-requested work outside TASKS.md (2026-12-22): Home is the assistant ("Make this a job", one-click Start, job chat while the agent works, Queue form removed), done and pushed in `3635ee6`. Then the UI redesign (sidebar, Home as the chat, safe markdown, readable job steps, job page with a status card and tabs), done in session 8; see DECISIONS.md "UI redesign".
- CI: `.github/workflows/ci.yml` on `https://github.com/VinGuar/DeskOs` (public). Runs on push to main and on PRs.
- Test summary: vitest 2509 tests pass and 38 are skipped locally on Windows (review session; the skips are opt-in desk tests and real-Mac and real-Linux tests off those OSes); Playwright e2e green locally (30, review session). Lint, typecheck, boundary, em dash, secret scan clean. Coverage floors (85%) enforced in CI on ubuntu. Mutation score 88.3% on the first three safety-critical modules (break at 85%); redaction alone 99.1%.

## What works (verified)
- Replies from the triage list, begun from nothing or from the suggested one, put in Approvals and sent once approved (M5-T05 part 3b, F4 AC3, AC4): `packages/ui-core/src/shell/triage.test.tsx`, `apps/web/e2e/triage.spec.ts` (from the suggestion to the sent comment), on a scripted GitHub and model. Screenshots in light and dark checked. Not tried on a real account.
- AI suggestions on the selected triage item, asked for by key or button, stopped, and explained when there is none (M5-T05 part 3a, F4 AC3, AC6): `packages/ui-core/src/shell/triage.test.tsx`, `apps/web/e2e/triage.spec.ts`, on a scripted model and pasted chat. Screenshots in light and dark checked. A suggested reply on screen has unit tests only. Not tried on a real model.
- Moving through the triage list by keyboard and mouse, and putting an item at another priority or back (M5-T05 part 2, F4): `packages/ui-core/src/shell/triage.test.tsx`, `apps/web/e2e/triage.spec.ts`, on pasted chat. Screenshots in light and dark checked. Not tried on real accounts, nor with a screen reader.
- The triage list in the app, reading only (M5-T05 part 1, F4 AC2, AC5): `packages/ui-core/src/shell/triage.test.tsx`, `apps/web/e2e/triage.spec.ts`, on pasted chat. Screenshots in light and dark checked. Not tried on real accounts.
- Failing checks on the owner's own pull requests in the triage list, contributed by the SWE pack and gone with it (M5-T04 part 4, F4): `packages/core/src/triage/{findings,list,rank}.test.ts`, `packages/pack-swe/src/check-signals.test.ts`, `apps/daemon/src/triage-routes.test.ts`, on a scripted GitHub. No UI yet, not tried on the real GitHub.
- A reply to a triage item goes through Approvals and is sent once approved; no send path works without an approval (M5-T04 part 3c, F4 AC4): `packages/core/src/triage/replies.test.ts`, `apps/daemon/src/{send-paths,triage-routes}.test.ts`, on a scripted GitHub. No UI yet, not tried on a real account.
- Suggestions for triage items, made when asked, served with their item, and gone with the messages they were made from (M5-T04 part 3b, F4 AC3, AC6): `packages/core/src/triage/suggestion-runs.test.ts`, `apps/daemon/src/triage-routes.test.ts`, on a scripted model. No UI yet, not tried on a real model.
- A suggested ask and reply for a triage item, in core (M5-T04 part 3a, F4 AC3, AC6): `packages/core/src/triage/suggest.test.ts`, on a scripted model, with the injection corpus. Not tried on a real model.
- "Wrong priority" marks (M5-T04 parts 2a and 2b, F4 feedback): `packages/core/src/triage/feedback.test.ts` (when a mark holds and ends, what it teaches, bounds as properties), `marks.test.ts` and `list.test.ts` there (kept, limited, forgotten with the connector), `apps/daemon/src/triage-routes.test.ts` (set, taken back, over a restart, one workspace only, audit without text). No UI yet.
- That list is ranked, each item with its priority and the reasons for it, from signals and dates only (M5-T04 part 1, F4 AC1, AC2, AC6 for ranking): `packages/core/src/triage/rank.test.ts` (golden order, properties, injection corpus), `apps/daemon/src/triage-routes.test.ts`. The weights are a first guess, not tried on real messages.
- The list of what waits on the owner, kept and served by the daemon, one item per matter, in its workspace only (M5-T03, F4 AC5): `packages/core/src/triage/list.test.ts`, `apps/daemon/src/triage-routes.test.ts`, on a scripted GitHub and pasted chat. No UI yet, not tried on real accounts.
- What GitHub asks of the owner, for triage (M5-T03 part 1b, F4): `packages/connectors/github/src/triage.test.ts`, on a scripted GitHub, with the injection corpus. Not used by the app yet, not tried on the real GitHub.
- AI summaries on the brief page, asked for with a button, each sentence with its facts (M5-T02 part 3b-2, F3 AC3): `packages/ui-core/src/shell/work.test.tsx`, `apps/web/e2e/work.spec.ts`, on a scripted model. Not tried on a real model.
- Summaries of work items kept, checked again when the facts change, and served by the daemon (M5-T02 part 3b-1, F3 AC3): `packages/core/src/context/{summary-runs,snapshot-engine,brief}.test.ts`, `apps/daemon/src/work-routes.test.ts`, on a scripted model.
- An AI summary of a work item whose every sentence cites stored facts, in core only (M5-T02 part 3a, F3 AC3): `packages/core/src/context/summary.test.ts`, on a scripted model, with the injection corpus. Not used by the app yet, not tried on a real model.
- Restore: a work item's brief opens the mode that belongs to it (M5-T02 part 2c, F3): `packages/ui-core/src/shell/work.test.tsx`, `apps/daemon/src/work-routes.test.ts`, `apps/web/e2e/work.spec.ts` on a fake desk. Not tried on a real desk.
- Work items and "where I left off" in the app, AI off (M5-T02 part 2b, F3 AC2): `packages/ui-core/src/shell/work.test.tsx`, `apps/web/e2e/work.spec.ts` (a note written by hand shows up live). Screenshots in light and dark checked. Not tried with the owner's own work items.
- A work item's brief from facts alone, AI off (M5-T02 part 2a, F3 AC2): `packages/core/src/context/brief.test.ts`, and `apps/daemon/src/work-routes.test.ts` over a real daemon.
- Snapshots of work items in core (M5-T02 part 1a): `packages/core/src/context/snapshot-engine.test.ts`, on a real vault with scripted providers. Run by the daemon (part 1b): `apps/daemon/src/snapshots.test.ts`.
- Lines for bash, zsh, fish, and PowerShell profiles keep each command by themselves (M5-T01 part 3b-2): `apps/daemon/src/terminal/shell-lines.test.ts`, typed into the real shells. Not tried in a real profile or terminal window.
- Running a command through DeskOS keeps it, and `record` keeps one from stdin (M5-T01 part 3b-1): `apps/daemon/src/terminal/*.test.ts`, with the real entry point in a process of its own. By hand on Windows: `npm --version`, and output cut off by `| head`. Ctrl+C was not tried.
- Terminal history, opt-in, redacted before writing, and its facts about a work item (M5-T01 part 3a): `packages/core/src/{terminal/history,redact/terminal}.test.ts`, `packages/pack-swe/src/terminal-context.test.ts`, `apps/daemon/src/terminal.test.ts`.
- Unresolved review comments of a pull request, for Ask and as a fact about a work item (M5-T01 part 2b-2): `packages/connectors/github/src/{client,connector}.test.ts`, `apps/daemon/src/pull-context.test.ts`, on a scripted GitHub; the queries were checked against GitHub's published schema by hand. Not tried on the real GitHub.
- Pull request facts about a work item (M5-T01 part 2b-1): `packages/pack-swe/src/pull-context.test.ts`, and through the real GitHub connector on scripted answers `apps/daemon/src/pull-context.test.ts`. Not shown yet, not tried on the real GitHub.
- Repository and job facts about a work item (M5-T01 part 2a): `packages/pack-swe/src/git-context.test.ts` (real git), `packages/core/src/context/jobs-provider.test.ts`. Not used by the daemon or shown yet.
- Context providers in core (M5-T01 part 1): `packages/core/src/context/*.test.ts`, on a fake connector. Not used by the daemon or shown yet.
- Connecting and disconnecting GitHub, Slack, and calendar addresses in the Connectors view (M4-T07 part 3b-1): `packages/ui-core/src/shell/connectors.test.tsx`, `apps/web/e2e/connectors.spec.ts`, on a scripted GitHub. Not tried with a real token.
- Connectors synced on a schedule by the daemon (M4-T07 part 2): `apps/daemon/src/sync-schedule.test.ts`, on the fake connector. No real service was synced yet, and nothing in the UI shows it.
- Sync engine in core (M4-T07 part 1): `packages/core/src/connectors/connector-sync.test.ts`, on the fake connector.
- Jobs started together on one repository no longer fail now and then: `packages/pack-swe/src/worktree-provider.test.ts` ("one after another").
- Outlook replies, shown to the owner and sent through the gate (M4-T06 part 6): `packages/connectors/msgraph/src/reply.test.ts`, on a scripted mailbox. Off by default. Not tried with an account.
- Gmail replies, shown to the owner and sent through the gate (M4-T06 part 5): `packages/connectors/google/src/reply.test.ts`, on a scripted mailbox. Off by default. Not tried with an account.
- Slack messages and thread replies, shown to the owner and sent through the gate (M4-T06 part 4): `packages/connectors/slack/src/send.test.ts`, on a scripted Slack. Off by default. Not tried with a token.
- The pull request on the job page (M4-T06 part 3b-3): `apps/daemon/src/pull-requests.test.ts`, `packages/ui-core/src/shell/jobs.test.tsx`, `apps/web/e2e/queue.spec.ts`. Scripted GitHub; not tried on the real one.
- From an approved push to an approved pull request (M4-T06 part 3b-2): `apps/daemon/src/pull-requests.test.ts`, the whole daemon with real git and a scripted GitHub. Off by default, not tried on the real GitHub.
- Pushing exactly the approved commit to a job's own branch (M4-T06 part 3b-1): `packages/pack-swe/src/push.test.ts`, real git against a local bare repository. Not tried on the real GitHub.
- Replies that cannot be sent, or did not clearly go through, in Approvals (M4-T06 part 2): `packages/core/src/chat/chat-proposals.test.ts`, `apps/daemon/src/connectors.test.ts`, `apps/web/e2e/shell.spec.ts`.
- Opening a GitHub pull request for an approved commit, through the gate (M4-T06 part 3a): `packages/connectors/github/src/pull-request.test.ts`, on a scripted GitHub. Not tried on the real one.
- GitHub comments, drafted locally and posted through the gate (M4-T06 part 1): `packages/connectors/github/src/comment.test.ts` (see TESTING.md), on a scripted GitHub. Not tried on the real one.
- MCP servers in the daemon (M4-T05 part 3): `apps/daemon/src/connectors.test.ts` (see TESTING.md), on a small real server. Not tried with a third-party server.
- MCP bridge connector (M4-T05 part 2): `packages/connectors/mcp-bridge/src/connector.test.ts` (see TESTING.md), on scripted servers. Not tried with a third-party server.
- MCP client (M4-T05 part 1): `packages/connectors/mcp-bridge/src/{client,process}.test.ts` (see TESTING.md), on scripted servers and a small real process. Not tried with a third-party server.
- Outlook in the daemon (M4-T04 part 4): `apps/daemon/src/sign-ins.test.ts`, "Microsoft" (see TESTING.md), on a scripted Microsoft. Not tried with an account.
- Outlook calendar connector (M4-T04 part 3): `packages/connectors/msgraph/src/{outlook-calendar,outlook-event}.test.ts` (see TESTING.md), on a scripted calendar. Not tried with an account.
- Outlook mail connector (M4-T04 part 2): `packages/connectors/msgraph/src/{outlook,outlook-message}.test.ts` (see TESTING.md), on a scripted mailbox. Not tried with an account.
- Slack in the daemon (M4-T03 part 3): `apps/daemon/src/connectors.test.ts` (see TESTING.md), on a scripted Slack. Not tried with a token.
- Slack connector (M4-T03 part 2): `packages/connectors/slack/src/{connector,message}.test.ts` (see TESTING.md), on a scripted workspace. Not tried with a token.
- Slack client (M4-T03 part 1): `packages/connectors/slack/src/client.test.ts` (see TESTING.md), on scripted answers. Not tried with a token.
- Paste-in for email and chat (M4-T02 part 5b-3a): `packages/connectors/paste/src/*.test.ts` and `apps/daemon/src/connectors.test.ts` (see TESTING.md). UI (part 5b-3b): `packages/ui-core/src/shell/pastes.test.tsx`, Playwright `apps/web/e2e/pastes.spec.ts`; screenshots in light and dark checked.
- Mail from an import folder (M4-T02 parts 5b-1 and 5b-2): `packages/connectors/mail/src/*.test.ts` and `apps/daemon/src/connectors.test.ts` (see TESTING.md), on hand-written files in real temp folders. No real export tried.
- Documents from a local folder (M4-T02 part 5a): `packages/connectors/folder/src/connector.test.ts` and `apps/daemon/src/connectors.test.ts` (see TESTING.md), on real temp folders. By hand: only the listing, on this repository in OneDrive. Files kept only in the cloud not tried.
- Reading Google Docs and Slides (M4-T02 part 4): `packages/connectors/google/src/drive.test.ts` and `apps/daemon/src/sign-ins.test.ts` (see TESTING.md). Against a scripted Google, not the real one.
- Calendar feeds and files (M4-T02 part 2b): `packages/connectors/ics/src/*.test.ts` and `apps/daemon/src/connectors.test.ts` (see TESTING.md). By hand: a file and a public Google holiday feed through the real daemon and `connect`. No secret address, Outlook, or iCloud feed tried.
- Reading Google Calendar events (M4-T02 part 2a): `packages/connectors/google/src/calendar.test.ts` (see TESTING.md). Against scripted calendars, not the real Google.
- Google sign-in in the daemon (M4-T02 part 1b): `apps/daemon/src/sign-ins.test.ts`, `packages/connectors/google/src/client.test.ts` (see TESTING.md). Against a scripted Google, not the real one.
- OAuth sign-in package (M4-T02 part 1a): `packages/connectors/oauth/src/*.test.ts`, against a scripted service over real HTTP on this machine: PKCE (RFC 7636 example), forged and repeated redirects ignored, declined and partial consent, timeout and abort, refresh once for many callers, replaced refresh tokens, outages, ended sign-ins, sign-out during a refresh, no token or service text in errors. Not tried against Google.
- Connector config and tokens (M4-T01 part 3): `apps/daemon/src/connectors.test.ts` (see TESTING.md). Nothing syncs on a schedule yet (M4-T07).
- GitHub sync (M4-T01 part 2): `packages/connectors/github/src/connector.test.ts`, on a scripted repository: every kind of item once and a quiet repository gives nothing, items that change between pages are not lost, many issues in one second, late pushes, unfinished runs and deployments asked again, first sync limits, refused listings skipped and caught up later, token, rate limit, and 5xx failures resumed, unreadable cursors, cursor size at the most repositories. Not tried with a token.
- GitHub client (M4-T01 part 1): `packages/connectors/github/src/*.test.ts`: headers, etags, page links, redirects and links to other origins refused, every failure kind, rate limit waits on a fake clock, size cap, abort, no token or response text in errors, one test over real HTTP on this machine; schemas on hand-written fixtures. Not tried with a token.
- Windows desk adapter (M3-T03): monitors with work area and DPI, open apps (Start menu name, exe, packaged apps), web pages (new browser window), folders, terminals, then place them to the pixel (DPI aware, border compensated, maximize for full), reuse open windows (AC4), global hotkeys, window list for Save current layout, display-change events, toasts. One PowerShell helper per daemon, restarted on loss. Unit tests on a scripted desk on every OS (`packages/adapters/os-windows/src/*.test.ts`), the contract suite against the real adapter (`os-system`), real-helper tests on Windows, opt-in real windows (`DESKOS_DESK_TESTS=1`), and TESTING.md D1 to D11 on this machine.
- mac desk adapter (M3-T02, built, CI pending, never run on a real Mac): the same features as Windows through an Objective-C helper built with the Command Line Tools on first use; Accessibility for moving windows (macOS's prompt once, then a failed result naming the setting); Carbon hotkeys that follow the keyboard layout; no Spaces. Decisions tested on a scripted Mac desk on every OS (`packages/adapters/os-mac/src/*.test.ts`); the real helper and the contract suite run on the macOS CI job.
- Linux desk adapter (M3-T04, wired into `createSystemOsAdapter`; run against a real X server only in CI, on a bare Xvfb display with no window manager, never on a Linux desktop): X11 through a python3 helper (`helper.py`, Xlib and XRandR through ctypes): RandR monitors with per-monitor work areas, EWMH windows, placing with frame and shadow compensation, maximize for full, virtual desktops, `XGrabKey` hotkeys; apps from desktop entries, folders and pages from the mimeapps.list defaults, 15 known terminals; Wayland and no session answer "not supported" per capability. Tested on a scripted desk on every OS (`packages/adapters/os-linux/src/*.test.ts`), and on ubuntu CI against Xvfb (`real-desk.test.ts`: the real helper, a mode run twice, hotkeys with a real XTest key press, and the contract suite).
- Modes UI (M3-T06): Modes view, editor, hotkey recorder, Save current layout, results per window, palette `Mode: <name>`, a bar for hotkey and palette runs over other views: `packages/ui-core/src/shell/modes.test.tsx`, Playwright `apps/web/e2e/modes.spec.ts` on a fake two-screen desk. macOS and Linux desks say "not supported" until their adapters land.
- UI redesign (owner's request): sidebar shell, Home as the full-page chat with an Agent switch, safe markdown (`packages/ui-core/src/shell/markdown.test.tsx`), tool steps as sentences (`steps.test.ts`), job page with status card and tabs (`jobs.test.tsx`, `job-chat.test.tsx`), sidebar and views (`render.test.tsx`, `chat.test.tsx`, `home.test.tsx`), Playwright `apps/web/e2e/*.spec.ts` 16/16. Screenshots of every view in light and dark checked by hand.
- Home assistant (owner's request): "Make this a job" checkbox, one-click Start of a fully written job card, job chat that takes messages while the agent works, Queue form removed: `packages/core/src/chat/chat-proposals.test.ts` ("Make this a job"), `packages/core/src/jobs/job-manager.test.ts` (talk while it works), `apps/daemon/src/chat-safety.test.ts`, `apps/daemon/src/job-routes.test.ts`, `packages/ui-core/src/shell/home.test.tsx`, Playwright `apps/web/e2e/home.spec.ts`. Local: vitest 1136 passed, 2 skipped; e2e 16/16.
- pnpm monorepo with `packages/core`, `packages/ui-core`, `packages/testkit`: `pnpm install`, `pnpm typecheck` (TS 7 strict, `noUncheckedIndexedAccess`), `pnpm lint` (Biome).
- Fake claude binary with 8 presets, each spawned as a real process: `packages/testkit/src/fake-claude/fake-claude.test.ts`.
- FakeClock, fixture loader (CRLF normalization, path escape refusal): their `*.test.ts` files.
- Boundary check, pre-commit secret hook, em dash check, fixture hygiene: `scripts/*.test.ts`.
- Atomic write with crash and Windows EPERM/EBUSY retry tests: `packages/core/src/storage/atomic.test.ts`.
- `JsonStore` (one JSON file per record) and `JsonlLog` (append-only, serialized appends, torn-line recovery, size rotation): `packages/core/src/storage/*.test.ts`.
- Frontmatter parse/serialize (CRLF, BOM, YAML 1.2 core, unknown fields round trip): `packages/core/src/vault/frontmatter.test.ts`.
- File naming and slugs (unicode, illegal chars): `packages/core/src/vault/naming.test.ts`.
- `Vault` create/read/write/update/remove/walk, path guard (traversal, absolute, UNC, dot folders, symlink/junction escape): `packages/core/src/vault/vault.test.ts`.
- `NoteIndex` (MiniSearch): metadata by path and id, search, duplicate ids, snapshot round trip: `packages/core/src/search/note-index.test.ts`.
- Reconcile, `loadIndex` from snapshot, rebuild-from-scratch equality, corrupt snapshot fallback: `packages/core/src/search/index-sync.test.ts`.
- `VaultWatcher` debounce, subtree reconcile, periodic full scan, plus real fs.watch add/edit/rename/delete on all OSes: `packages/core/src/search/vault-watcher.test.ts`.
- `JsonlLog` daily rotation: `packages/core/src/storage/jsonl-log.test.ts`.
- `.env` files git-ignored, `.env.example` names only: `scripts/env-files.test.ts`.

- Core note schemas (six types, `derived` block), `NoteRepository`, `Job` + `JobRepository` with workspace check: `packages/core/src/entities/*.test.ts`.
- `EventBus` (topics, patterns, workspace views, handler isolation): `packages/core/src/events/bus.test.ts`. Triggers incl. DST gap/overlap and half-hour zones: `packages/core/src/scheduler/triggers.test.ts`. `Scheduler` (restart recovery hold/rerun, missed runs, retries, timeout, no overlap, concurrency cap, pause/resume, stop grace, corrupt and foreign records, wall clock jump): `packages/core/src/scheduler/scheduler.test.ts`. `KeyedLock`: `packages/core/src/util/keyed-lock.test.ts`.

- `AuditLog` (append, redaction of secret-looking keys, filters, workspace check, daily rotation): `packages/core/src/audit/audit-log.test.ts`. `ApprovalGate` (hash-bound single-use expiring approvals, inbox claimed once, bypass hunt, kill switch, restart, audit-failure fail-closed, caller cannot edit a submitted request): `packages/core/src/approvals/approval-gate.test.ts`. `canonicalJson`/`sha256Json`: `packages/core/src/util/canonical-json.test.ts`.

- `definePack`/`PackCatalog`, extension points, `PackHost` (load, unload, rollback, timeout, connector needs, namespacing, approvals facade, vocabulary, two-workspace isolation): `packages/core/src/packs/*.test.ts`.

- `SecretStore` (AES-256-GCM sealed file, key in keychain, AAD binding, lost key fails closed, tamper detection, workspace separation): `packages/core/src/secrets/secret-store.test.ts`. `OsKeychain` against the real Windows Credential Manager (opt-in): `packages/adapters/keychain/src/os-keychain.test.ts`.
- `ConnectorHost` (tiers, act off by default and per type, act rebuilt from the approval through the gate, bypass hunt, kill switch, health mapping, timeouts, malformed responses, disconnect wipes secrets) with `FakeConnector`: `packages/core/src/connectors/connector-host.test.ts`.
- Daemon (127.0.0.1 only, token in keychain, bearer auth, Host and Origin checks, no CORS, body caps, hardening headers, static UI serving with traversal tests, approvals, audit, panels, kill switch, WebSocket auth and per-workspace event streams): `apps/daemon/src/*.test.ts`. Real-process smoke run on Windows: shell 200, API without token 401, foreign Host 421.
- Web UI shell (workspace switcher, dashboard panels, approvals inbox, audit log, command palette, theme, kill switch, live updates): `packages/ui-core/src/**/*.test.ts(x)` and Playwright `apps/web/e2e/shell.spec.ts`.
- `OsAdapter`, `parseHotkey`, `FakeOsAdapter`, `SystemOsAdapter` (config dir per OS), `createSystemOsAdapter` (the platform's adapter): `packages/core/src/os/`, `packages/adapters/os-*`.
- Job queue (F1): state table, limits parking jobs with an approval request, restart recovery including a real killed process, kill switch, three real worktrees through the daemon: `packages/core/src/jobs/job-manager.test.ts`, `apps/daemon/src/jobs.test.ts`. Reads no longer make atomic writes fail on Windows: `packages/core/src/storage/atomic.test.ts`.
- Queue and review UI (M2-T04): `apps/daemon/src/job-routes.test.ts`, `packages/ui-core/src/shell/jobs.test.tsx`, Playwright `apps/web/e2e/queue.spec.ts`.
- Post-run tests (M2-T05): `packages/core/src/jobs/test-run.test.ts`, the "post-run tests" suite in `job-manager.test.ts` (cwd, env allowlist, pass, fail, timeout, cannot start, cancel and kill switch mid-test, owner-only command), `packages/core/src/util/resolve-command.test.ts` (Windows lookup rules on every OS, a real `.cmd` on Windows), daemon routes and config, UI, e2e (default command passes, typed command fails with output).
- Approve and delivery (M2-T06): `packages/pack-swe/src/delivery.test.ts` (real repos: fast-forward, target moved, conflict, work changed after approval, branch not checked out, owner's uncommitted edits, no hooks, no identity), the "approve and delivery" suite in `job-manager.test.ts` (asks first, binds prepared params, reject, failure, withdraw, kill switch, restart, lookalike request), `apps/daemon/src/jobs.test.ts` (three parallel jobs on one repository approved through the HTTP inbox all land on main: the M2 exit flow), UI and e2e.
- Ask chat engine (M2b-T01): `packages/core/src/chat/*.test.ts` (CLI flags with every tool off, streaming, fallback without partial messages, fail closed on offered tools, MCP servers, or tool blocks, errors, timeout, abort, size cap, scratch folder removed, env allowlist; conversation files, workspace stamp, delete, caps; engine AI switch with zero model calls, history budget, one answer at a time, cancel, delete mid-answer, audit before send), `apps/daemon/src/chat.test.ts` (employer default off, AI on with its own model, streaming to the asking workspace only, isolation, delete survives restart, shutdown saves a running answer as cancelled).
- Ask context (M2b-T02): `packages/core/src/chat/context.test.ts` (query words, budget, citation parsing, extension point), `sources.test.ts` (notes, work items with open-work background, jobs, resolve, workspace stamp), engine context suite (refs, citations, follow-up words, failing and slow sources skipped, items of foreign kinds dropped, budget, cancel during retrieval), prompt data sections (breakout attempts, kinds and refs cannot change tags), daemon: citation opens the original, asking B about A's content sends none of it (AC3), planning question gets open work and recent jobs.
- Ask proposals, redaction, injection (M2b-T03): `packages/core/src/chat/proposals.test.ts` (block syntax, each kind, malformed blocks stay as text, cap of 5, the system prompt's own example, edits), `chat-proposals.test.ts` (answering runs nothing; accept saves a plain note, creates a work item, returns a job form and creates nothing, drafts a reply into the inbox that is sent only after approval, rejected or not-enabled replies never sent, restart re-watch, once-only accept, dismiss), `packages/core/src/redact/secrets.test.ts` (15 rules, near misses, idempotent), `apps/daemon/src/chat-safety.test.ts` (proposal routes, chat bypass hunt over every writing route, 35-case injection corpus through Ask with an obedient model: no tool field, attack inside data sections, secrets redacted, nothing created or changed).
- Workspace isolation across every layer and a zero-connector workspace: `apps/daemon/src/isolation.test.ts`. `pack-hello` through the full stack and the pack toggle suite: `apps/daemon/src/pack-hello.test.ts`.
- Action items out of a meeting (M5-T06 part 1): `packages/core/src/meetings/*.test.ts` (owner matching, speakers, lists of people, subtitle files; quotes, owners who were not there, dates, flags; transcript, notes, or event alone; the injection corpus; audit without content). On a scripted model only.

## In progress
- M5-T03, T04, T05: done. M5-T06: part 1 done. Next: part 2 (HANDOFF.md "Next, in order").

## Blockers
- None.

## Watching CI without gh
- `gh` is not installed. Public repo, so the REST API works unauthenticated (60 req/hr): `/repos/VinGuar/DeskOs/actions/runs?head_sha=<sha>`, `/actions/runs/<id>/jobs`, and `/check-runs/<job id>/annotations` for failure messages. Full job logs need auth. For gitleaks failures, run the gitleaks release binary locally: `gitleaks git --redact .`.

## Known issues and tech debt
- Repo lives inside OneDrive: medium. OneDrive can lock files mid-install and mid-write. Recommend moving to a non-synced path such as `C:\dev\deskos`.
- Fake claude event shapes were verified against the CLI docs in M2-T02, not against a real run yet: medium until the owner runs the real-CLI checks in TESTING.md.
- Orphaned agents: when the daemon is killed, its agent process keeps running until it next writes to its closed stdout or finishes; on resume a second agent could briefly share the sandbox. Not killed by stored pid (pid reuse). Medium. Fix idea: a lock file in the sandbox the agent holds, or a process group / job object per agent (adapter code).
- Approval held across the kill switch lives in memory only; a restart while paused drops it and the job goes to review: low.
- Local Node 24.15.0 on Windows: vitest workers exit with 0xC0000409 now and then. Cause found in the review: libuv 1.51.0 reads an uninitialized struct (nodejs/node#62991), fixed in Node 24.16.0. CI runs Node 22. Fix: the owner upgrades Node here (`winget upgrade OpenJS.NodeJS.24`). Low.
- Post-run tests run the code the agent wrote with no OS-level isolation (network open, any file the user can reach). Env is reduced (no Claude credentials, no DeskOS variables) and the command is owner-only, but a hostile change could still act during `pnpm test`: medium. Fix with the per-agent process group / job object work in the adapters, plus network off where the OS allows. RUNBOOK warns the owner.
- No "run tests again" button on review: tests rerun only with the next agent run: low.
- Two Claude sessions worked in this folder at once on 2026-12-22: one committed (`1f3844f`, a docs commit) with the other's half-done M2-T05 files staged. Run one builder session per working tree, or give each its own worktree: medium (process, not code).
- File-change limit is checked only after a run (worktree diff stages the index): low.
- CI actions (`actions/checkout@v4`, `setup-node@v4`, `pnpm/action-setup@v4`, `gitleaks-action@v2`) target Node 20 and GitHub warns they are being forced onto Node 24: low. Bump to current majors when convenient. `ubuntu-latest` moves to Ubuntu 26 from 2026-10-19.
- DeskOS rewrites of hand-edited notes drop YAML comments and convert CRLF to LF: low. Fix later with the `yaml` Document API if users complain.
- `Vault.create` checks the name is free, then writes. Not race-safe across processes. Fine while the daemon is the only writer.
- `JsonlLog` assumes one writer process per log.
- Search performance at 100k notes (SPEC 10.8, p95 under 100 ms) is not measured yet: belongs to the scale suite (SPEC 10.3 item 9).
- Windows: renaming a folder while the watcher is reading a file inside fails once with EPERM. Inherent to Windows; reads are short.
- Scheduler: a handler that ignores its AbortSignal holds its slot and marker until it returns (JS cannot kill a promise): low. Handlers must honor the signal; pack authors need to know.
- Packs run in-process: module-level state in a pack is shared across workspaces. Authors must keep state inside `register`. Note for `docs/PACK_AUTHORING.md`: low.
- ApprovalGate binds the action spec, not the `fn` passed to `execute`. Each act implementation must build `fn` from `approval.action` only; cover each in the bypass hunt as they land: medium. Covered so far: connector act (M1-T06), job continue (M2-T03), job delivery (M2-T06).
- Delivery pins the work by commit id, but `deliver` merges the target branch in first when it moved, so what lands is the approved work plus the owner's own newer commits: by design, noted in DECISIONS.md.
- Enabling packs from the UI and editing workspaces are not exposed yet: packs come from `config.json`, changes need a daemon restart: low until M7 onboarding.
- `VaultWatcher` is not started by the daemon yet, so notes edited outside DeskOS show up in search and Ask only after a restart: medium now that Ask reads notes. Start it in `WorkspaceRuntime`.
- No axe accessibility scan in e2e yet (SPEC 10.5 item 9): planned for M7-T04, the accessibility pass.
- Pack features cannot address a specific connector yet (only kinds); `pack-hello` assumes a connector named `chat`. Revisit with real connectors in M4.
- Home's right column (jobs, pack panels) hides on windows narrower than 1100 px; jobs stay reachable from the sidebar, pack panels do not: low. Fix: show the panels on a narrow window too.
- The Ask prompt changed in session 8 (agents cannot run commands); the eval report in `docs/evals/` predates it until the owner reruns `pnpm eval`.
- Scheduler `rerun` policy has no cap: a handler that crashes the daemon every time reruns on every start: low. Add a cap if it shows up.
- Windows modes: the windows a mode placed are remembered in memory only, so after a daemon restart the first run of a mode opens new web pages and terminals instead of reusing the old ones (apps and folders are still found): low. Persist the remembered windows (by process start time, not pid alone).
- Windows modes: no virtual desktops (no documented API to create or switch them) and no DeskOS views as targets (needs one-time sign-in links): spec deviations, low.
- mac modes: the helper is built on the owner's Mac, so the first desk action needs Apple's Command Line Tools and takes a few seconds; without the tools every desk action fails with how to install them: low (documented in RUNBOOK). Notifications show under Script Editor (osascript): low until DeskOS has an app.
- Linux: `helper.py` has not run against an X server yet: medium until the Xvfb test and a run on a real desktop. On Wayland DeskOS cannot arrange windows or hold hotkeys (compositors allow no app to): by design, documented. X11 has no per-screen scale; every screen reports `Xft.dpi` / 96: low.
- GitHub: check runs are closed to fine-grained tokens, so results a third-party app reports only as check runs will not show (Actions runs and commit statuses do): low. A GitHub App login would fix it.
- macOS CI job sometimes gets no hosted runner and is cancelled (four runs on 2026-12-22, one green in between): low. If it comes back for good, try `macos-15-intel` (DECISIONS.md entry).

## Next actions (do these in order)
1. M5-T06 part 2 (meetings in the daemon), then on through M5 (HANDOFF.md "Next, in order"). M4-T08 waits on the owner's recordings.
2. Review leftovers worth doing alongside (HANDOFF.md "Review", "Found, not fixed").
3. Owner: upgrade Node to 24.16 or later; decide whether listed MCP tools may run without an approval.
4. Owner: the M3 exit (TESTING.md D1 to D14 on a real Mac; a real Linux desktop if one is around).
5. Owner: try Windows modes by hand (TESTING.md D2 to D10, the parts not run), `pnpm eval` on the real model.

## Open questions for the owner
- Repo is public; Section 12 default was private. Keep public? (default: keep, owner created it)
- Move the repo out of OneDrive? (default: stay put)
- Section 12 decisions: all defaults adopted, see DECISIONS.md. Change any?

## Session log (newest first)

### 2026-12-30 overnight pass 34
- Did: M5-T06 part 1 (`bc08578`): action items out of a transcript, notes, or a calendar event, in core. HANDOFF: the entries on M5-T05 parts 1 and 2 were taken out, they are here and in DECISIONS.md.
- Verified by: on Windows lint, typecheck, boundary, em dash, secret scan clean. Full unit run: 3450 passed, 1 timed out ("three parallel jobs", a known flake); that file passed alone. No browser tests: no UI or route was touched. CI run 52802310737 on `bc08578`: all six green, macOS included.
- Next: M5-T06 part 2.
- Decisions: DECISIONS.md "Action items out of a meeting (M5-T06, part 1)". No new dependencies.

### 2026-12-30 overnight pass 33
- Did: M5-T05 part 3b (`d51c84e`): "Reply" on the selected item in Triage. M5-T05 ticked. HANDOFF: the entries on M5-T04 parts 3b and 3c were taken out, they are here and in DECISIONS.md.
- Verified by: on Windows lint, typecheck, boundary, em dash, secret scan clean. Full unit run: 3377 passed, 1 timed out ("three parallel jobs", a known flake); that file passed alone. Browser tests: 40 of 41 passed in one run of all; the new one failed there on a gap in the scripted GitHub, and passed with the whole triage file after the fix. CI run 52798626077 on `d51c84e`: all six green, macOS included.
- Next: M5-T06 part 1.
- Decisions: DECISIONS.md "Replies in the app (M5-T05, part 3b)". No new dependencies.

### 2026-12-30 overnight pass 32
- Did: M5-T05 part 3a (`12d61c0`): "AI suggestion" on the selected item in Triage. HANDOFF: the entries on M5-T04 parts 2b and 3a were taken out, they are here and in DECISIONS.md.
- Verified by: on Windows lint, typecheck, boundary, em dash, secret scan clean. Full unit run: 3350 passed; "three parallel jobs" timed out and `daemon.test.ts` was lost to the known worker crash (0xC0000409); both files passed when run again alone. Coverage floors left to CI's ubuntu. All 40 browser tests passed. CI run 52793824626 on `12d61c0`: all six green, macOS included (that covers part 2 on macOS too).
- Next: M5-T05 part 3b (replies).
- Decisions: DECISIONS.md "Suggestions in the app (M5-T05, part 3a)". No new dependencies.

### 2026-12-30 overnight pass 31
- Did: M5-T05 part 2 (`dc1d070`): one item selected in the Triage view, J, K, arrows, and Enter, keys 1 to 5 and 0 (and buttons) to mark a priority and take it back, the keys shown on screen. HANDOFF: the entries on M5-T04 parts 1 and 2a were taken out, they are here and in DECISIONS.md.
- Verified by: on Windows lint, typecheck, boundary, em dash, secret scan clean. Full run with coverage: 3361 passed, one known flake ("three parallel jobs" timed out) passed alone. A second coverage run lost `connectors.test.ts` to the known worker crash (0xC0000409), so the floors were left to CI's ubuntu. All 38 browser tests passed. CI run 52788800597 on `dc1d070`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS was still queued for a runner when the docs were pushed (capacity).
- Next: M5-T05 part 3.
- Decisions: DECISIONS.md "The triage list by keyboard, and marking (M5-T05, part 2)". No new dependencies.

### 2026-12-30 overnight pass 30
- Did: M5-T05 part 1 (`00f69ee`): the Triage view, its sidebar count, and "Go to Triage". HANDOFF: the entries on M5-T03 were taken out, they are here and in DECISIONS.md.
- Verified by: on Windows lint, typecheck, boundary, em dash, secret scan clean. Full run with coverage next to two browser runs: 3348 passed, 7 failed (6 of them on the 20 s limit), all in files that pass alone (`--maxWorkers=3`, 76 passed): three heavy runs at once are too much for this machine. The 37 browser tests passed, `shell.spec.ts` after its list of sidebar items got the new one. CI run 52783843267 on `00f69ee`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS was cancelled without ever getting a runner (capacity).
- Next: M5-T05 part 2.
- Decisions: DECISIONS.md "The triage list in the app (M5-T05, part 1)". No new dependencies.

### 2026-12-30 overnight pass 29
- Did: M5-T04 part 4 (`3fa07b4`): packs add to triage through `triageSignalPoint`; the SWE pack reports failing checks on the owner's own open pull requests. `PullItems` and `answerInTime` split out and shared. HANDOFF: the entries on M5-T01 and M5-T02 were taken out, they are here and in DECISIONS.md.
- Verified by: on Windows lint, typecheck, boundary, em dash, secret scan clean. Full run with coverage: 3345 passed, one known flake ("three parallel jobs" timed out) passed alone; the floors were left to CI's ubuntu. All 36 browser tests passed. CI run 52780308336 on `3fa07b4`: all six green, macOS included.
- Next: M5-T05 part 1.
- Decisions: DECISIONS.md "Signals from packs (M5-T04, part 4)". No new dependencies.

### 2026-12-30 overnight pass 28
- Did: M5-T04 part 3c (`495c3ff`): `TriageReplies` puts the owner's reply to a triage item in Approvals, one at a time per place, and it is sent once approved; `POST triage/reply`; `GET triage` tells whether an item can be answered and which request waits; `send-paths.test.ts` covers F4 AC4.
- Verified by: on Windows lint, typecheck, boundary, em dash, secret scan clean. Full run with coverage: 3323 passed, one known flake ("three parallel jobs" timed out) passed alone; the floors were left to CI's ubuntu. All 36 browser tests passed. CI run 52776710191 on `495c3ff`: all six green, macOS included.
- Next: M5-T04 part 4.
- Decisions: DECISIONS.md "Using a reply (M5-T04, part 3c)". No new dependencies.

### 2026-12-30 overnight pass 27
- Did: M5-T04 part 3b (`40549da`): `SuggestionRuns` keeps suggestions in memory, one at a time per item, and drops each with the messages it rests on; routes to ask for one and to stop it; `GET triage` gives it with its item.
- Verified by: lint, typecheck, the three checks, and all unit tests on Windows (3310 passed; "three parallel jobs" timed out under load and passed alone), all 36 browser tests. CI run 52773399389 on `40549da`: all six green, macOS included (that covers part 3a on macOS too).
- Next: M5-T04 part 3c.

### 2026-12-30 overnight pass 26
- Did: M5-T04 part 3a (`92c5a0a`): `TriageSuggester` has a model say what an item asks and write a reply to start from; both are checked against the messages, nothing is stored or sent, the ranking is untouched.
- Verified by: on Windows lint, typecheck, boundary, em dash, secret scan clean. Full run: 3282 passed; known local flakes only (`jobs.test.ts` three parallel jobs timed out, the worker of oauth's `session.test.ts` crashed with 0xC0000409); both files passed alone. Coverage of `suggest.ts`: 98% lines, 92% branches. Playwright not run locally (no UI or route touched), CI ran it. CI run 52770353802 on `92c5a0a`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS was still queued for a runner after about 8 minutes when the docs were pushed (capacity), so check that job in the docs push's run.
- Left off at: M5-T04 part 3b.
- Decisions: DECISIONS.md "The AI pass on a triage item (M5-T04, part 3a)". No new dependencies.

### 2026-12-30 overnight pass 25
- Did: M5-T04 part 2b (`437e109`): the owner's "wrong priority" marks are kept in `.deskos/triage-marks/`, set and taken back with `PUT triage/priority`, used by the daemon's list, and forgotten with their connector. M5-T03 ticked (macOS green on the same code in run 52765077502).
- Verified by: on Windows lint, typecheck, boundary, em dash, secret scan, audit clean. Full run with coverage: 3242 passed; known local flakes only (`jobs.test.ts` three parallel jobs timed out, workers of `chat.test.ts` and `isolation.test.ts` crashed with 0xC0000409); those three files passed alone. That run ended before it reported the coverage floors: CI's ubuntu decides them. Playwright: both halves passed. CI run 52766428678 on `437e109`: all six green, macOS included.
- Left off at: M5-T04 part 3a.
- Decisions: DECISIONS.md "Keeping the marks (M5-T04, part 2b)". No new dependencies.

### 2026-12-30 overnight pass 24
- Did: M5-T04 part 2a (`2580cce`): `rankTriage` takes the owner's marks; one decides where its own item stands, all together move others a few bounded points.
- Verified by: on Windows lint, typecheck, boundary, em dash, secret scan clean. Tests run in three parts: core with coverage 1198 passed (`feedback.ts` 100% lines, 98% branches); the rest passed but for known local flakes: two 20 s timeouts (`jobs.test.ts` three parallel jobs, `push.test.ts` in pack-swe) and a 0xC0000409 worker crash (`sign-ins.test.ts`); those three files passed alone. Playwright not run locally (no UI or route touched), CI ran it. CI run 52762668699 on `2580cce`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS still queued for a runner when the docs were pushed (capacity), so M5-T03 stays unticked.
- Left off at: M5-T04 part 2b.
- Decisions: DECISIONS.md "Feedback on the ranking (M5-T04, part 2a)". No new dependencies.

### 2026-12-30 overnight pass 23
- Did: M5-T04 part 1 (`687647f`): `rankTriage` gives every item a priority, a score, and its reasons; the daemon's list is ranked before the cut at 500.
- Verified by: on Windows lint, typecheck, boundary, em dash, secret scan, audit clean. Full run with coverage: 3218 passed; two known local flakes (`jobs.test.ts` three parallel jobs timed out, the worker of `connectors.test.ts` crashed with 0xC0000409), both files passed alone. Triage coverage 99% statements, 96% branches. Playwright 36 passed. CI: run 52760564953 on `687647f`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS still queued for a runner when the docs were pushed (capacity).
- Left off at: M5-T04 part 2.
- Decisions: DECISIONS.md "Ranking (M5-T04, part 1)". No new dependencies.

### 2026-12-30 overnight pass 22
- Did: M5-T03 part 3 (`0af2ea1`): the daemon keeps the list of what waits on the owner in memory, serves it at `GET /api/workspaces/:ws/triage`, and tells of changes with `triage.changed`.
- Verified by: `pnpm check` on Windows: 3214 passed, 1 timed out at 20 s, a known local flake (`jobs.test.ts` three parallel jobs); that file passed alone. Playwright 36 passed with `DESKOS_E2E_PORT=47951` (47912 is still held by the old harness, pid 40320, left alone). Coverage floors were decided on CI: the local run ends at the same flake before it reports them. CI run 52756283322 on `0af2ea1`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS was cancelled because it never got a runner (capacity).
- Left off at: M5-T04 part 1.
- Decisions: DECISIONS.md "The daemon keeps the list (M5-T03, part 3)". No new dependencies.

### 2026-12-30 overnight pass 21
- Did: M5-T03 part 2b (`119cb25`): a chat message or mail that points to a pull request or issue which also waits on the owner is one item with it, both linked (F4 AC5). A link changes nothing else of the item. Not used by the app yet.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. Full vitest run with coverage: 3204 passed, 1 timed out at 20 s, a known local flake (`jobs.test.ts` three parallel jobs); that file passed alone. Playwright not run locally (no UI or route touched). CI run 52753393155 on `119cb25`: all six green, macOS included.
- Left off at: M5-T03 part 3.
- Decisions: DECISIONS.md "Joining across sources (M5-T03, part 2b)": only a connector says which page an item is about, because calendars keep the event's id in the query. No new dependencies.

### 2026-12-30 overnight pass 20
- Did: M5-T03 part 2a (`cd46a4b`): everything in one thread becomes one item, made of what still waits on the owner; their own later message answers what came before. Not used by the app yet.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. Full vitest run: 3183 passed, 2 timed out at 20 s, both known local flakes (`jobs.test.ts` three parallel jobs, `push.test.ts` exactly the approved commit); both files passed alone. Playwright not run locally (no UI or route touched). CI run 52747975581 on `cd46a4b`: all six green, macOS included.
- Left off at: M5-T03 part 2b.
- Decisions: DECISIONS.md "Folding a thread (M5-T03, part 2a)". No new dependencies.

### 2026-12-30 overnight pass 19
- Did: M5-T03 part 1c (`09518df`): deadlines written in a message ("by Friday", "due January 8", "by 5pm tomorrow") are read from the message's own date in the owner's time zone. Not used by the app yet.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. All 205 vitest files in two parts at once (core and daemon with coverage, floors met; the rest): 3169 passed, none failed. Playwright not run locally (no UI or route touched). CI run 52745204561 on `09518df`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS was still queued for a runner after about 9 minutes when the docs were pushed (capacity), so this part has not run on macOS yet: check that job in the docs push's run.
- Left off at: M5-T03 part 2.
- Decisions: DECISIONS.md "Deadlines in a text (M5-T03, part 1c)". No new dependencies.

### 2026-12-30 overnight pass 18
- Did: M5-T03 part 1b (`81d720e`): GitHub items are marked with what they have to do with the owner, and triage reads from that: reviews asked for, assignments, mentions, reviews that want changes, unresolved comments. Not used by the app yet.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. All 204 vitest files in two parts at once (core and daemon with coverage, floors met; the rest): 3111 passed, none failed. After that a typing fix in `triage.ts`, with the GitHub and daemon connector tests run again. Playwright not run locally (no UI or route touched). CI run 52743244185 on `81d720e`: all six green, macOS included.
- Left off at: M5-T03 part 1c.
- Decisions: DECISIONS.md "What GitHub asks of the owner (M5-T03, part 1b)". No new dependencies.

### 2026-12-30 overnight pass 17
- Did: M5-T03 part 1a (`11942db`): connectors say what an item asks of the owner (who, which question, which conversation, due when), core checks it and makes a triage item of it. Mail, chat, and calendar invitations have it. Not used by the app yet. M5-T02 ticked: macOS is green.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. Full vitest run with coverage: 3101 passed, none failed, floors met. Playwright not run locally (no UI or route touched). Tested on scripted services only. CI run 52740341142 on `11942db`: all six green, macOS included (that covers M5-T02 parts 3b-1 and 3b-2 on macOS too, so M5-T02 is `[x]`).
- Left off at: M5-T03 part 1b.
- Decisions: DECISIONS.md "What a triage item is (M5-T03, part 1a)". No new dependencies.

### 2026-12-30 overnight pass 16
- Did: M5-T02 part 3b-2 (`c56c122`): the brief page has a Summary part. Summarize has the model write it, Stop ends it, each sentence links to its facts, and the page says why when there is none.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. Full vitest run (`--maxWorkers=50%`): 3054 passed, none failed. Playwright: 36 passed, run as two halves. Screenshots in light and dark checked. No real model was called. CI run 52737687588 on `c56c122`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS was still queued for a runner after about 8 minutes when the docs were pushed (capacity), so check that job in the docs push's run. The run on `dcbbca6` was cancelled by this push before macOS got a runner.
- Left off at: M5-T03 part 1.
- Decisions: DECISIONS.md "The summary on the brief page (M5-T02, part 3b-2)". No new dependencies.

### 2026-12-30 overnight pass 15
- Did: M5-T02 part 3b-1 (`24221bd`): the daemon makes a summary of a work item when asked, keeps it in the snapshot note, and drops each sentence once its facts change. Part 3b was split; the button on the brief page is 3b-2.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. Full vitest run: 3044 passed, 2 failed, the known 20 s timeouts under load in `jobs.test.ts` and `push.test.ts`, which passed alone (17). Playwright: 34 passed, run as two halves. No real model was called. CI run 52735110481 on `24221bd`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS was still queued for a runner after about 9 minutes when the docs were pushed (capacity), so check that job in the docs push's run. Part 3a's docs run 52733778637 was green, macOS included.
- Left off at: M5-T02 part 3b-2.
- Decisions: DECISIONS.md "Summaries in the daemon (M5-T02, part 3b-1)". No new dependencies.

### 2026-12-30 overnight pass 14
- Did: M5-T02 part 3a (`d5ae8e1`): in core, an AI summary of a work item from its facts, and the citation checker that drops every sentence it cannot trace to them. Not used by the app yet.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. Full vitest run: 3028 passed, 2 failed, the known 20 s timeouts under load in `jobs.test.ts` and `push.test.ts`, which passed alone (17). Core coverage floors met (`summary.ts` branches 88.49%). Playwright not run locally (no UI or route touched). No real model was called. CI run 52731800102 on `d5ae8e1`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS was still queued for a runner after 12 minutes when the docs were pushed (capacity), so check that job in the docs push's run. Part 2c's docs run 52730385413 was green on all six.
- Left off at: M5-T02 part 3b.
- Decisions: DECISIONS.md "The AI summary and its citation checker (M5-T02, part 3a)". No new dependencies.

### 2026-12-30 overnight pass 13
- Did: M5-T02 part 2c (`3923d96`): a work item's note names its mode, chosen on the brief page; Restore opens it, there and from the palette.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. Full vitest run: 2990 passed, 2 failed, the known 20 s timeouts under load in `jobs.test.ts` and `push.test.ts`, which passed alone (17). Daemon coverage floors met (branches 86.83%). Playwright: 34 passed, run as two halves. A light theme screenshot checked, dark not. CI run 52728787779 on `3923d96`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS was still queued for a runner after 9 minutes when the docs were pushed (capacity), so check that job in the docs push's run.
- Left off at: M5-T02 part 3.
- Decisions: DECISIONS.md "Restore opens the matching mode (M5-T02, part 2c)". No new dependencies.

### 2026-12-30 overnight pass 12
- Did: the fish lines keep the last command before the terminal closes, and leave a typed `exit` out (`42d2be6`, `18398d6`). The testkit's `spawnCapture` no longer ends in an unhandled EPIPE.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. Full vitest run in two halves: 2987 passed, none failed. The EPIPE test showed the unhandled error without the fix. Playwright not run here (no UI or route change). fish, zsh, and bash in a real terminal: CI's ubuntu only. CI run 52725547507 on `18398d6`: ubuntu (coverage floors too), Windows, e2e, gitleaks, audit green; macOS was still queued for a runner when the docs were pushed (capacity), so check that job in the docs push's run.
- Left off at: M5-T02 part 2c.
- Decisions: DECISIONS.md "A closing terminal no longer stops the recorder in fish (M5-T01, part 3b-2)". No new dependencies.

### 2026-12-30 overnight pass 11
- Did: M5-T02 part 2b (`949c00d`): the work items view, the brief page, palette commands, and two client methods. Looked into two older CI failures and wrote them down as the next step.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. Full vitest run: 2985 passed, 1 failed, the known 20 s timeout under load in `jobs.test.ts`, which passed alone (7). Playwright: 33 passed, run as two halves with a daemon each (one test listed the sidebar's items and needed the new one). CI run 52721522510 on `6d50809` (carries `949c00d`): all six green, macOS included.
- Left off at: the fish and EPIPE failures, then M5-T02 part 2c.
- Decisions: DECISIONS.md "The brief in the app (M5-T02, part 2b)". No new dependencies.

### 2026-12-30 overnight pass 10
- Did: M5-T02 part 2a (`2d49cfe`): providers mark what a fact means for the work, core sorts a snapshot into a brief, two read-only routes, and the topic `work_item.changed`. Part 2 split; 2b is the UI.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows; Playwright 31 passed. Full coverage run: 2959 passed, 2 failed, one file lost to the known worker crash (oauth's `sign-in.test.ts`); the failures were the two known 20 s timeouts under load (`jobs.test.ts`, `push.test.ts`). All three files passed alone afterwards. No single full run was green, so the coverage floors were checked by CI only. CI run 52717284776 on `2d49cfe`: Windows, e2e, gitleaks, audit green; ubuntu failed only in the fish test of `shell-lines.test.ts`, which this change does not touch (see the gotcha); macOS was still queued. CI run 52718049642 on `cd3e798` (docs only, same code): ubuntu with the coverage floors, Windows, e2e, gitleaks, audit green; macOS was still queued for a runner after about 8 minutes (capacity), so this part has not run on macOS yet: check that job in the next docs push's run.
- Left off at: M5-T02 part 2b.
- Decisions: DECISIONS.md "The brief from facts alone (M5-T02, part 2a)". No new dependencies.

### 2026-12-30 overnight pass 9
- Did: M5-T02 part 1b (`c3798cd`, `b88c5b8`): the daemon runs the snapshot engine and, for the first time, a `VaultWatcher`, so notes edited by hand are seen while it runs. Config `context.update_within_seconds`. Found and fixed on the way: a recursive watch on Windows makes each write below it about three times as slow (120 syncs took 5.6 s instead of 2.6 s), so dot folders are left out; constant file events could put the watcher off for ever; a folder that cannot be watched would have failed the workspace's start.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows; Playwright 31 passed. Full coverage run: 2955 passed, 3 failed: one domain word in a core test (fixed) and two 20 s timeouts under load (`jobs.test.ts`, `push.test.ts`). All three files passed alone afterwards, and the daemon suite passed whole with its floors met (branches 86.97%). No single full run was green. CI run 52713756428 on `c3798cd` failed on ubuntu (`jobs.test.ts`: Node's recursive watch on Linux fails with ENOENT when a folder vanishes while it is listed, and the watcher took that for an error and stopped watching); fixed in `b88c5b8` with `node-watch.test.ts`. CI run 52714427172 on `b88c5b8`: all six green, macOS included.
- Left off at: M5-T02 part 2.
- Decisions: DECISIONS.md "Snapshot engine in the daemon (M5-T02, part 1b)". No new dependencies.

### 2026-12-30 overnight pass 8
- Did: M5-T02 part 1a (`9c5c052`): the snapshot engine in core. Part 1 split; 1b wires it into the daemon. Ask's note search leaves snapshots out.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. `pnpm test:coverage`: 2938 passed, 82 skipped, floors met, but one file (oauth's `session.test.ts`) lost to the known worker crash; it passed alone (14). The new tests ran three more times without a flake. No UI or route touched, so no e2e run here. CI run 52710120543 on `9c5c052`: all six green, macOS included.
- Left off at: M5-T02 part 1b.
- Decisions: DECISIONS.md "Snapshot engine (M5-T02, part 1a)". No new dependencies.

### 2026-12-30 overnight pass 7
- Did: M5-T01 part 3b-2 (`661a596`, `040b3ae`): lines for shell profiles. M5-T01 is done. Playwright names failed tests in CI's annotations.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. The full `pnpm test:coverage` had two 20 s timeouts under load (2925 passed): `jobs.test.ts` "three parallel jobs" and `push.test.ts`; a second run of core and daemon timed out in `jobs.test.ts` again and lost `sign-ins.test.ts` to the worker crash. All three files passed alone. The coverage floors were therefore checked only by CI's ubuntu job. Playwright: 31 passed. CI run 52704947178 on `661a596` failed on ubuntu (the tests put their stand-in recorder in a path with a backslash, from which node loads no ES module; fixed in `040b3ae`) and in e2e (test unknown, see the gotcha). CI run 52706777356 on `040b3ae`: all six green, macOS included.
- Left off at: M5-T02 part 1.
- Decisions: DECISIONS.md "Lines for shell profiles (M5-T01, part 3b-2)". No new dependencies.

### 2026-12-30 overnight pass 6
- Did: M5-T01 part 3b-1 (`7c30689`): the recorder, and a wrapper that runs one command and keeps it. Part 3b split; 3b-2 is the lines for shell profiles. Also: a workspace reached by a link now gets the right folder in its records.
- Verified by: lint, typecheck, boundary, em dash, secret scan on Windows. The full `pnpm test:coverage` had one failure (2913 passed, 80 skipped): `jobs.test.ts`, "three parallel jobs", timed out at 20 s while other work ran beside it. That file passed alone (7), then all of core (951) and the daemon (306) with coverage over the floors. No UI or route touched, so no e2e run here. CI run 52701078410: all six green, macOS included (that covers part 3a on macOS too).
- Left off at: M5-T01 part 3b-2.
- Decisions: DECISIONS.md "Recording commands (M5-T01, part 3b-1)". No new dependencies.

### 2026-12-30 overnight pass 5
- Did: M5-T01 part 3a (`3691524`): the terminal history's store, redaction, setting, and provider. Part 3 split; 3b is the recorder.
- Verified by: lint, typecheck, boundary, em dash, secret scan, `pnpm test:coverage` (2887 passed, 80 skipped, floors met) on Windows. No UI or route touched, so no e2e run here. CI run 52696979235 failed on ubuntu in `jobs.test.ts` (three fake agents shared one temp file; fixed in `0c8298b`). CI run 52698509128 on `0c8298b`: ubuntu, Windows, e2e, gitleaks, audit green; macOS was still queued for a runner after about 10 minutes when the docs were pushed (capacity), so this part has not run on macOS yet: check that job in the docs push's run.
- Left off at: M5-T01 part 3b.
- Decisions: DECISIONS.md "Terminal history (M5-T01, part 3a)". No new dependencies.

### 2026-12-30 overnight pass 4
- Did: M5-T01 part 2b-2 (`2b9c675`): unresolved review comments through GitHub's GraphQL API, described for Ask, told as a fact by `pack-swe`.
- Verified by: lint, typecheck, boundary, em dash, secret scan, `pnpm test:coverage` (2810 passed, 80 skipped, floors met), e2e (31 passed, on other ports: 47912 was held by a harness left over from the evening before) on Windows. CI run 52694525833: all six green, macOS included (that covers part 2b-1 on macOS too).
- Left off at: M5-T01 part 3.
- Decisions: DECISIONS.md "Unresolved review comments (M5-T01, part 2b-2)". No new dependencies.

### 2026-12-30 overnight pass 3
- Did: M5-T01 part 2b-1 (`d2c9b44`): `ctx.items` for packs, pull request facts in `pack-swe`. Part 2b split; 2b-2 is unresolved review comments, GraphQL decided for it.
- Verified by: lint, typecheck, boundary, em dash, secret scan, and `pnpm test:coverage` on Windows, twice. First run: a boundary word in a comment (fixed) and a 20 s timeout in `jobs.test.ts` (known local flake, passed alone). Second run: 2780 passed, 80 skipped, floors met, but one worker crashed (0xC0000409, Node 24.15) in oauth's `sign-in.test.ts`, which passed alone (14). No UI or route touched, so no e2e run here. CI run 52692046211: ubuntu, Windows, e2e, gitleaks, audit green; macOS was still queued for a runner after 8 minutes when the docs were pushed (capacity), so this part has not run on macOS yet: check that job in the docs push's run.
- Left off at: M5-T01 part 2b-2.
- Decisions: DECISIONS.md "Connected items for packs (M5-T01, part 2b)". No new dependencies.

### 2026-12-30 overnight pass 2
- Did: M5-T01 part 2a (`c0049e3`): job facts in core, repository facts in `pack-swe`, `ctx.folder` for features, one way of running git (`git.ts`). Part 2 split; 2b is the pull request.
- Verified by: lint, typecheck, boundary, em dash, secret scan, `pnpm test:coverage` (2770 passed, 80 skipped, floors met) on Windows. No UI or route touched, so no e2e run here. CI run 52689598651: ubuntu, Windows, e2e, gitleaks, audit green; macOS still queued for a runner when the docs were pushed.
- Left off at: M5-T01 part 2b.
- Decisions: DECISIONS.md "Repository and job facts (M5-T01, part 2a)". No new dependencies.

### 2026-12-30 overnight pass 1
- Did: M5-T01 part 1 (`76f513b`): the context provider contract with `gatherContext`, core's conversations and events, `SyncedContextSource.related`.
- Verified by: lint, typecheck, boundary, em dash, secret scan, `pnpm test:coverage` (2755 passed, 80 skipped, floors met) on Windows. No UI or route touched, so no e2e run here. CI run 52686375546: ubuntu, Windows, e2e, gitleaks, audit green; macOS cancelled because no runner picked it up (capacity), so this code has not run on macOS yet: the next run covers it.
- Left off at: M5-T01 part 2.
- Decisions: DECISIONS.md "Context providers (M5-T01)". No new dependencies.

### 2026-12-30 short session (owner-started)
- Did: decided M5 starts while M4-T08 waits on the owner (DECISIONS.md "Spec deviations"), pointed HANDOFF at M5-T01, restarted the overnight loop.
- Left off at: M5-T01, for the loop's first pass.

### 2026-12-29 session (owner-started)
- Did: M4-T07 part 4b: connectors gone from the config are forgotten when the workspace opens; paste folders stay (`6a2b8c8`, CI green on all six). Part 4a: complete listings in the connector contract, sweeping in `ConnectorSync`, Google Calendar and Gmail send them (`31be274`, `b05d124`). Part 4c: purging what somebody wrote after `retention.raw_days` (`d81d1bd`). M4-T08 part 1: a contract suite every connector answers, with failure modes; it found GitHub taking "nothing readable" for success. The MCP orphan test race on macOS (`0569534`). MCP orphan test no longer asks a server whose input Node closed (`8b7e979`).
- Verified by: `pnpm check` 2532 passed (38 skipped); one run hit the known 0xC0000409 worker crash in `sign-ins.test.ts`, which passes alone (42). CI on each push (HANDOFF.md).
- Then: M4-T08 part 2, a recorded public calendar feed (`58cf71d`, its fixture made to name example domains in `c2fc472`). M4-T09: Ask reads what connectors brought in, cites it, opens it, and drafts replies through the connector (DECISIONS.md "Ask reads what connectors brought in").
- Verified by (M4-T09): `pnpm check` and `pnpm test:e2e` 31 passed.
- Then: M4-T08 part 3, the `record` command with a deny-by-default scrubber, and replays of every recording.
- CI run 52640038945 on `24205cf` green on all six: M4-T07 and M4-T09 done. On the way: daemon branch coverage fell under its floor (the record command's entry point), fixed in `24205cf`.
- Left off at: M4-T08 waits for the owner's recordings (RUNBOOK "Recording a connector for tests"). Next: M5 once M4's exit is met.
- Decisions: DECISIONS.md "Connectors gone from the config", "Sweeping what a source no longer has", "Purging what somebody wrote", "Connector contract tests". New internal package `@deskos/connector-contract`; no new outside dependencies.

### 2026-12-23 review session (owner-started, not the loop)
- Did: reviewed the loop's 100 commits (3bc4d92 to 0daa48f) by area with subagents and the official API docs; fixed what was verified wrong, a test first where possible, in 21 commits, `095c7c9` to `78991fc` (list in HANDOFF.md "Review"). Reverted the loop's unfinished part 3c (kept as a patch outside the repository). Found the cause of the local 0xC0000409 crash (Node 24.15.0).
- Verified by: `pnpm check` 2509 passed (38 skipped) and `pnpm test:e2e` 30 passed on the last code change; CI on each push (HANDOFF.md has the latest run).
- Left off at: M4-T07 part 4.
- Decisions: DECISIONS.md "Review of the overnight loop's work (3bc4d92 to 0daa48f)". No new dependencies.

### 2026-12-23 overnight loop, pass 43
- Did: M4-T07 part 3b-2 (`f291dc0`, `2589116`): browser sign-in and server values in the Connectors view; `has_client_secret` and `values` in `GET connectors`; RUNBOOK steps now start in the view.
- Verified by: static checks clean; `pnpm test:coverage` 2486 passed (37 skipped), floors met, before the wording fix; after it the ui-core tests (176) and Playwright (30) passed again; looked at in headless screenshots. CI run 51378488288 on `2589116`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS was still queued for a runner, and the docs push after it started a new run on the same code, so check macOS there.
- Left off at: M4-T07 part 4, sweeping and purging.
- Decisions: DECISIONS.md "Signing in and server values in the Connectors view (M4-T07, part 3b-2)". No new dependencies.

### 2026-12-23 overnight loop, pass 42
- Did: M4-T07 part 3b-1 (`77b06b6`): a token or a secret address is pasted, replaced, and removed in the Connectors view; `has_secret` in `GET connectors`; a good check overrules an older refusal.
- Verified by: static checks clean; `pnpm test:coverage` 2467 passed (37 skipped) with oauth's `microsoft.test.ts` lost to the known 0xC0000409 crash, then the oauth package alone (55 passed) and `apps/daemon` alone (260 passed, 95.6% statements, 87.8% branches); Playwright 28 passed; looked at in headless screenshots. CI run 51375748797 on `77b06b6`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS was still queued for a runner, and the docs push after it started a new run on the same code, so check macOS there.
- Left off at: M4-T07 part 3b-2, the browser sign-in and server values in the view.
- Decisions: DECISIONS.md "Connecting from the Connectors view (M4-T07, part 3b-1)". No new dependencies.

### 2026-12-23 overnight loop, pass 41
- Did: M4-T07 part 3a (`dce53da`): the Connectors view (state, last good sync, failure and next try, items kept, "Sync now", count in the sidebar), its routes, health asked again after a complete sync, and the audit view without regular syncs. The e2e daemon now syncs a scripted GitHub.
- Verified by: static checks clean; full run 2462 passed (37 skipped) with `connectors.test.ts` lost to the known 0xC0000409 crash, then all of `apps/daemon` alone: 260 passed, 95.6% statements, 87.9% branches; Playwright 28 passed; the view looked at in a headless screenshot. CI run 51372446900 on `dce53da`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS was still queued for a runner after 8 minutes, and the docs push after it started a new run on the same code, so check macOS there.
- Left off at: M4-T07 part 3b, connecting from the view.
- Decisions: DECISIONS.md "Connectors view (M4-T07, part 3a)". No new dependencies.

### 2026-12-23 overnight loop, pass 40
- Did: M4-T07 part 2 (`296524c`): the daemon syncs every connector on its own interval, at once after it is connected, and not while the kill switch is on. Disconnecting deletes what came in, a new sign-in starts over, the Outlook connectors drop the ids they hold in memory then. M4-T06 flipped: run 51366692560 on `1149ac0` was green on all jobs including macOS.
- Verified by: static checks clean; `pnpm test:coverage` 2458 passed (37 skipped), floors met; Playwright 25 passed. CI run 51369242259 on `296524c`: green on all six jobs including macOS.
- Odd: `connectors.test.ts` lost its worker once to the known 0xC0000409 crash, passed alone and in the full run.
- Left off at: M4-T07 part 3, the health panel.
- Decisions: DECISIONS.md "Syncs on a schedule (M4-T07, part 2)". No new dependencies.

### 2026-12-23 overnight loop, pass 39
- Did: M4-T07 part 1 (`6aa4878`): the sync engine and the store for synced items, in core. Fixed a real bug a red CI run showed (`0a5403d`): jobs started together on one repository could fail, because git does not guard `worktree add` against itself. `2537a55` makes one new test behave the same on Linux (run 51361433569 failed on it).
- Verified by: static checks clean; `pnpm test:coverage` 2442 passed (37 skipped), floors met. The worktree test fails without the fix. CI run 51362522677 on `2537a55`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS was cancelled after about 18 minutes in the queue, no runner took it. So M4-T06 parts 4 to 6, the sync engine, and the worktree fix are not checked on macOS yet. Playwright not run locally (no UI or route change; CI runs it).
- Not verified: the engine with a real connector or from the daemon.
- Left off at: M4-T07 part 2, the daemon runs the engine.
- Decisions: DECISIONS.md "Sync engine (M4-T07, part 1)" (with a spec deviation: items are not vault notes) and "Worktrees of one repository, one at a time". No new dependencies.

### 2026-12-23 overnight loop, pass 38
- Did: M4-T06 part 6 (`37c53bd`): the Outlook mail connector can answer a message as the owner, off by default, with the same rules as Gmail (now shared in the mail package). All parts of M4-T06 are built.
- Verified by: static checks clean; `pnpm test:coverage` 2420 passed (37 skipped), floors met. CI run 51357628708 on `37c53bd`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS was still queued for a runner after 10 minutes, so M4-T06 parts 4 to 6 are not checked on macOS yet. Playwright not run locally (no UI or route change; CI runs it).
- Not verified: a real Outlook account, in particular the sender Microsoft fills in and whether a reply stays in its conversation.
- Left off at: M4-T06 unchecked until a macOS job is green; then M4-T07, the sync engine.
- Decisions: DECISIONS.md "Outlook replies (M4-T06, part 6)". No new dependencies.

### 2026-12-23 overnight loop, pass 37
- Did: M4-T06 part 5 (`597bede`): the Gmail connector can answer a message as the owner, off by default. The approval names the addresses, and only those get it. Permission to send is asked for only once replies are turned on, with a new sign-in.
- Verified by: static checks clean; `pnpm test:coverage` 2387 passed (37 skipped), floors met. CI run 51354724675 on `597bede`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS was still queued for a runner after about 9 minutes, so parts 4 and 5 are not checked on macOS yet. Playwright not run locally (no UI or route change; CI runs it).
- Not verified: a real Gmail account.
- Left off at: M4-T06 part 6, Outlook reply.
- Decisions: DECISIONS.md "Gmail replies (M4-T06, part 5)". No new dependencies.

### 2026-12-23 overnight loop, pass 36
- Did: M4-T06 part 4 (`5cdc005`): the Slack connector can send a message or a thread reply as the owner, off by default. The draft says where it goes and what it answers; the text goes out literally, so it cannot notify anyone or hide a link. The hidden-character check moved to core.
- Verified by: static checks clean; `pnpm test:coverage` 2337 passed (37 skipped), floors met. CI run 51352012397: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS was still queued for a runner after 8 minutes, so part 4 is not checked on macOS until the docs push's run finishes. Playwright not run locally (no UI or route change; CI runs it).
- Not verified: a real Slack.
- Left off at: M4-T06 part 5, Gmail reply.
- Decisions: DECISIONS.md "Slack messages (M4-T06, part 4)". No new dependencies.

### 2026-12-23 overnight loop, pass 35
- Did: M4-T06 part 3b-3 (`dfd735b`): the job page says that a pull request request follows a push, and how it ended, with a link. The job records the result, also after a stop in between. The GitHub half of M4-T06 is done.
- Verified by: static checks clean; Playwright 25 passed; `pnpm test:coverage` 2282 passed (37 skipped) with one file lost to the known 0xC0000409 worker crash (`sign-ins.test.ts`), which passed alone (32); daemon coverage alone met its floor (86.8% branches). One test added after that run passed with its file. CI run 51349014598: green on all six jobs including macOS.
- Not verified: the real GitHub.
- Left off at: M4-T06 part 4, Slack message or thread reply.
- Decisions: DECISIONS.md "The pull request on the job page (M4-T06, part 3b-3)". No new dependencies.

### 2026-12-23 overnight loop, pass 34
- Did: M4-T06 part 3b-2, daemon side (`9f0d75a`): `JobManager` gets the destinations of GitHub connectors with `pull_request.open` on; after a push is approved, a pull request request goes to Approvals, once. Core's `ConnectorRequests` now carries replies and pull requests alike. The job page part and its e2e check are split off as 3b-3.
- Verified by: static checks clean, vitest 2290 passed (37 skipped, run in three shards), Playwright 24 passed. CI run 51346874511: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS was still queued for a runner when this pass moved on after a few minutes (capacity).
- Not verified: the real GitHub.
- Decisions: DECISIONS.md "The pull request after a push (M4-T06, part 3b-2)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 33
- Did: M4-T06 part 3b split in two; part 3b-1 (`fad34bf`): `push` as a second delivery mode of the worktree provider, offered only for destinations the workspace names. `JobManager` takes `destinations` and passes them at every step. The daemon passes none yet.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm test:coverage` (2282 passed, 37 skipped, floors met). No e2e run locally: no UI or daemon change. CI run 51344775658 on `fad34bf`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS never got a runner in the time this pass waited (queued, capacity). Not tried on the real GitHub.
- Left off at: M4-T06 part 3b-2, turning it on in the daemon and filing the pull request after the push.
- Decisions: DECISIONS.md "Pushing a job's branch (M4-T06, part 3b-1)". No new dependencies.

### 2026-12-23 overnight loop, pass 32
- Did: M4-T06 part 3a (`5ac7d03`): act type `pull_request.open` in the GitHub connector: checks the branch on GitHub is at the approved commit, then opens the pull request once. Off by default. No push and no job delivery yet (part 3b).
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm test:coverage` (2271 passed, 37 skipped, floors met on the second run; the first lost `apps/daemon/src/connectors.test.ts` and `oauth/src/session.test.ts` to the known 0xC0000409 worker crash). No e2e run locally: no UI or daemon change. CI run 51342938949 on `5ac7d03`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS never got a runner in the time this pass waited (queued, capacity). Not tried on the real GitHub.
- Left off at: M4-T06 part 3b, the job's "Open PR" delivery.
- Decisions: DECISIONS.md "Opening a pull request (M4-T06, part 3a)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 31
- Did: M4-T06 part 2 (`bea5e94`): Approvals say why a reply cannot be sent now and keep it waiting instead of using up the approval. A send that failed, timed out, or was cut off by a crash is kept with its text until dismissed, and says whether it may have been sent.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm test:coverage` (2225 passed, 37 skipped, floors met), all e2e specs in two runs. CI run 51341168806 on `bea5e94`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS never got a runner in the time this pass waited (queued, capacity). Not looked at on screen, not tried on the real GitHub.
- Left off at: M4-T06 part 3, GitHub open PR.
- Decisions: DECISIONS.md "When an approved reply is not sent (M4-T06, part 2)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 30
- Did: M4-T06 part 1 (`e1db86d`): drafts are made locally and need no write permission; write permission only where the config turns an act on. GitHub comments are the first: draft, approval, post once. The GitHub client stays GET-only otherwise. Approval summaries keep their line breaks.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm test:coverage` (2212 passed, 37 skipped; the worker for `modes.test.ts` crashed, the known local flake; the daemon suite rerun with coverage passed 220 of 220 with floors met), all e2e specs in two runs. CI run 51337637789 on `e1db86d`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS never got a runner in the time this pass waited (queued, capacity). Nothing was posted to the real GitHub.
- Left off at: M4-T06 part 2, showing the owner when posting is off or failed.
- Decisions: DECISIONS.md "Drafts and acts, GitHub comments (M4-T06, part 1)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 29
- Did: M4-T05 part 3 (`2e0d26d`, `707fa8d`): MCP servers can be configured (`provider: "mcp"`), `connect` asks for the values a server needs and seals them, and the daemon stops the server, killing it if it must, before it ends. M4-T05 is done.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm audit` (clean at high), `pnpm test:coverage` (2195 passed, 37 skipped, floors met), all e2e specs in two runs. CI run 51334938675 on `2e0d26d` failed on ubuntu: a new test expected Windows' wording for a missing program. Fixed in `707fa8d`; run 51335472526: green on all six jobs including macOS. The `connect` command was not run by hand.
- Left off at: M4-T06 part 1, drafts.
- Decisions: DECISIONS.md "MCP bridge: config and daemon (M4-T05, part 3)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 28
- Did: M4-T05 part 2 (`559a6cb`): the MCP bridge connector. It reads a server's resources and the results of the tools the owner listed, compares them with what was handed over before, and passes on what is new, changed, or gone. A broken resource or server holds nothing else up. Not used by the daemon yet.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm audit` (clean at high), `pnpm test:coverage` (a vitest worker crashed in `sign-ins.test.ts`, the known local flake, 2169 passed; the daemon suite rerun with coverage passed 200 of 200 with floors met). No e2e run locally: no UI or daemon change. CI run 51330879381 on `559a6cb`: green on all six jobs including macOS.
- Left off at: M4-T05 part 3, config and daemon wiring.
- Decisions: DECISIONS.md "MCP bridge: the connector (M4-T05, part 2)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 27
- Did: M4-T05 part 1 (`dd7e087`): read the MCP specification (2026-07-28, which dropped the handshake most servers still use), settled the design, built the client: starts a local server, finds out which revision it speaks, lists and reads resources, calls only tools the owner listed, stops idle or stuck servers with everything they started. Nothing uses it yet.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm audit` (clean at high), `pnpm test:coverage` (a vitest worker crashed in `sign-ins.test.ts`, the known local flake, 2133 passed; the daemon suite rerun with coverage passed 200 of 200 with floors met, so all 2156 have passed), the real-process tests five times. No e2e run locally: no UI or daemon change. CI run 51327981448 on `dd7e087`: green on all six jobs including macOS.
- Left off at: M4-T05 part 2, the connector.
- Decisions: DECISIONS.md "MCP bridge: protocol and client (M4-T05, part 1)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 26
- Did: M4-T04 part 4 (`3ef5384`): provider `microsoft` in the daemon for Outlook mail and calendar, `connect` without asking for a client secret, a sign-out message that fits a service without revoking, RUNBOOK steps. T04 done. Then fixed a test race (`32afe91`): the fake agent's record file could be read half written after a kill.
- Verified by: `pnpm check` and `pnpm test:coverage` (2124 passed, 37 skipped, floors met), `pnpm test:e2e` 23/23, `pnpm audit` (clean at high); after the fix lint, typecheck, and the full suite again, the affected tests five more times. CI run 51324302672 on `3ef5384`: Windows failed on the race, the other five green. CI run 51325300932 on `32afe91`: green on all six jobs including macOS.
- Left off at: M4-T05, the MCP bridge connector.
- Decisions: DECISIONS.md "Outlook in the daemon (M4-T04, part 4)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 25
- Did: M4-T04 part 3 (`a6d7bd3`): the Outlook calendar connector on a scripted calendar (main calendar, 30 days back and 180 ahead). Graph's list of changes only says whether anything is new; then the window is listed and compared with what was handed over, because Microsoft does not document what that list holds of repeating events. Not used by the daemon yet.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm audit` (clean at high), `pnpm test:coverage` (2115 passed, 37 skipped, floors met). No e2e run locally: no UI or daemon change. CI run 51322322107 on `a6d7bd3`: green on all six jobs including macOS.
- Left off at: M4-T04 part 4, config and connecting.
- Decisions: DECISIONS.md "Reading the Outlook calendar (M4-T04, part 3)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 24
- Did: M4-T04 part 2 (`8f400ce`): the Outlook mail connector on a scripted mailbox (inbox, sent items, archive; moves told from deletions; links kept in a state file, since core caps a cursor at 4,096 characters). Not used by the daemon yet. `mailPeople` in the mail package.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm audit` (clean at high), `pnpm test:coverage` (2093 passed, 37 skipped, floors met). No e2e run locally: no UI or daemon change. CI run 51319961213 on `8f400ce`: green on all six jobs including macOS. Run 51318044419 on `aafd0eb` (part 1's code): green on all six jobs.
- Left off at: M4-T04 part 3, the Outlook calendar connector.
- Decisions: DECISIONS.md "Reading Outlook mail (M4-T04, part 2)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 23
- Did: M4-T04 part 1 (`cab9c74`): Microsoft's docs read and logged, sign-in with Microsoft accounts (localhost redirect, no secret, scopes compared by meaning), and a read-only Graph client with message pages. Not used by the daemon yet.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm audit` (clean at high), `pnpm test:coverage` (2072 passed, 37 skipped, floors met; the first full run lost the new `microsoft.test.ts` to the known 0xC0000409 worker crash, it passed four times alone and in the second full run). No e2e run locally: no UI or daemon change. CI run 51315428494 on `cab9c74`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS had no runner after more than 10 minutes and was then replaced by the docs push, so this code is not proven on macOS yet: check the macOS job of the docs push after it.
- Left off at: M4-T04 part 2, the Outlook mail connector.
- Decisions: DECISIONS.md "Microsoft sign-in and Graph client (M4-T04, part 1)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 22
- Did: M4-T03 part 3 (`aebe1c6`): Slack in the daemon (config with channels, pasted user token), RUNBOOK steps with an app manifest. Checking the connector names missing permissions and unknown channels; tokens that are not a user's are refused unsent. The provider factories in `connectors.ts` share one helper for clock and fetch.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm audit`, `pnpm test:coverage` (2031 passed, 37 skipped, floors met; the first run had daemon branches at 84.86%, under the floor, fixed by the shared helper and a test). No e2e run locally: no UI or route change. CI run 51312769741 on `aebe1c6`: green on all six jobs including macOS.
- Left off at: M4-T04 part 1, Microsoft Graph: docs check, sign-in, client.
- Decisions: DECISIONS.md "Slack in the daemon (M4-T03, part 3)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 21
- Did: M4-T03 part 2 (`698d1ce`): the Slack connector (direct and group messages, selected channels, threads, edits, mentions), its cursor, message text, and a scripted Slack for tests. The shape of a chat message moved to core, shared with pastes.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm audit`, `pnpm test:coverage` (2012 passed, 37 skipped, floors met; the first full run lost `apps/daemon/src/connectors.test.ts` to the known 0xC0000409 worker crash, it passed alone and in the second full run). No e2e run locally: no UI or daemon change. CI run 51309316555 on `698d1ce`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS never got a runner (queued for over 10 minutes, then cancelled by the docs push), so the connector is not proven on macOS yet: check the macOS job of the docs push after it.
- Left off at: M4-T03 part 3, config and connecting.
- Decisions: DECISIONS.md "Slack connector (M4-T03, part 2)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 20
- Did: M4-T03 part 1 (`de06c81`): read Slack's current docs and logged them, chose the scopes and how to connect, built the read-only client. T03 is split in three; it stays open.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm audit`, `pnpm test:coverage` (1976 passed, 37 skipped, floors met). No e2e run locally: no UI or daemon change. CI run 51307200920 on `de06c81`: green on all six jobs including macOS.
- Left off at: M4-T03 part 2, the connector.
- Decisions: DECISIONS.md "Slack client (M4-T03, part 1)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 19
- Did: M4-T02 part 5b-3b (`163bb64`): the Pastes view (paste, list, delete with confirm), client methods for connectors and pastes, a palette command, RUNBOOK steps. M4-T02 flipped to done.
- Verified by: lint, typecheck, boundary, em dash, and secret checks, `pnpm test:coverage` (1948 passed, 37 skipped, floors met), Playwright 23/23 (run as two halves). CI run 51304329244 on `163bb64`: green on all six jobs including macOS. Run 51302620478 on `f22332f` went green on all six, so 5b-3a is proven on macOS.
- Left off at: M4-T03, Slack.
- Decisions: DECISIONS.md "The UI for pasting (M4-T02, part 5b-3b)". No new dependencies.

### 2026-12-23 overnight loop, pass 18
- Did: M4-T02 part 5b-3a (`dbfcb5c`): a connector for pasted email and chat (provider `paste`), with config, daemon routes to add, list, and delete, audit without content, and RUNBOOK steps. Part 5b-3 is split; the UI is 5b-3b.
- Verified by: `pnpm check` and `pnpm test:coverage` (1934 passed, 37 skipped, floors met on the second run: in the first, Windows killed the worker of `daemon.test.ts`, the known local flake; the file passed alone), `pnpm test:e2e` 20/20. CI run 51301435459 on `dbfcb5c` (part 5b-3a): green on ubuntu, Windows, e2e, gitleaks, and audit; macOS was still waiting for a runner after about 6 minutes, and the docs push replaced that run. So 5b-3a is not proven on macOS yet: the run of the docs push has the same code, check its macOS job first. The previous push's run 51299841225 went green on all six, so 5b-1 and 5b-2 are proven on macOS.
- Left off at: M4-T02 part 5b-3b.
- Decisions: DECISIONS.md "Paste-in for email and chat (M4-T02, part 5b-3a)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 17
- Did: M4-T02 part 5b-2 (`e302e3d`): a read-only connector for the `.eml` and mbox files in a local folder (provider `mail-files`), with config, daemon wiring, and RUNBOOK steps. Large mailboxes are read over several calls and go on where they grew; mail marked as spam or deleted is left out. The folder listing moved to core, shared with the documents folder.
- Verified by: `pnpm check` (1907 passed, 37 skipped) and `pnpm test:coverage` (floors met). e2e not run locally (no UI or route change). CI run 51296163897: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS cancelled because no hosted runner picked it up (annotation checked, arm64 capacity). So 5b-1 and 5b-2 are not proven on macOS yet.
- Left off at: M4-T02 part 5b-3.
- Decisions: DECISIONS.md "Mail from an import folder (M4-T02, part 5b-2)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 16
- Did: M4-T02 part 5b-1 (`1d67865`): new package `packages/connectors/mail` that reads `.eml` messages and streams mbox files, items marked `manual_source`. The message shape, address reading, and HTML to text moved there from the Google connector. Part 5b split in three.
- Verified by: every part of `pnpm check`, with `pnpm test:coverage` for the tests (1887 passed, 37 skipped, floors met). e2e not run locally (no UI or route change). CI run 51292330195: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS was still queued without a runner after about 13 minutes, and the docs push replaced the run. So 5b-1 is not proven on macOS yet: the run of the docs push has the same code, check its macOS job first.
- Left off at: M4-T02 part 5b-2.
- Decisions: DECISIONS.md "Reading exported mail files (M4-T02, part 5b-1)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 15
- Did: M4-T02 part 5a (`e4468c7`): a read-only connector for the Markdown and text files in a local folder, with config, daemon wiring, and RUNBOOK steps. `SnapshotStore` and the text cleaning moved to core, shared with the calendar file, Gmail, and Google Docs connectors.
- Verified by: every part of `pnpm check`, with `pnpm test:coverage` for the tests (1859 passed, 37 skipped, floors met). e2e not run locally (no UI or route change). CI run 51288081479 on `e4468c7`: green on all six jobs including macOS, which also covers part 4b (`1eb2bc2`).
- Left off at: M4-T02 part 5b.
- Decisions: DECISIONS.md "Documents from a local folder (M4-T02, part 5a)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 14
- Did: M4-T02 part 4b (`1eb2bc2`): Google Docs can be turned on from the config (`kind: "docs"`), with its own sign-in and only `drive.readonly`. RUNBOOK "Google Docs". Found that the docs and email fallbacks SPEC section 8 requires were not tracked; added them as part 5.
- Verified by: `pnpm check` (1835 passed, 36 skipped). One earlier run of `sign-ins.test.ts` alone lost its worker (0xC0000409, known here); it passed in the full run. e2e not run locally (no UI or route change). CI run 51283670469 on `1eb2bc2`: ubuntu, Windows, e2e, gitleaks, and audit green; macOS cancelled because no hosted runner picked it up (annotation checked: "not acquired by Runner of type hosted", arm64 capacity). Nothing tried against Google.
- Left off at: M4-T02 part 5a.
- Decisions: DECISIONS.md "Google Docs in the daemon (M4-T02, part 4b)". No new dependencies.

### 2026-12-23 overnight loop, pass 13
- Did: M4-T02 part 4a (`eb7ea51`): `DriveConnector`, read only, on a scripted Drive: Google Docs and Slides edited in the last 90 days, then changes by Drive's change list, as plain text with owners, last editor, and link. Part 4 was split; the daemon wiring is 4b.
- Verified by: lint, typecheck, boundary, em dash, secret scan, and `pnpm test:coverage` (1834 passed, 36 skipped, floors met). e2e not run locally (no UI or daemon change). CI run 51281078346 on `eb7ea51`: green on all six jobs including macOS. Nothing tried against Google. Drive API facts read from Google's pages.
- Left off at: M4-T02 part 4b.
- Decisions: DECISIONS.md "Reading Google Docs (M4-T02, part 4a)". No new dependencies.

### 2026-12-23 overnight loop, pass 12
- Did: M4-T02 part 3b (`8e7f7a7`): Gmail can be configured (provider `google`, kind `email`) with a sign-in of its own next to the calendar's; RUNBOOK steps. Then `f161f29`: `zoneRect` gave -0 for an edge that rounds to zero from below; a random-input test found it on CI. Fixed with a pinned test that fails without the fix.
- Verified by: before `8e7f7a7`: `pnpm check` 1819 passed, 36 skipped; e2e 20/20. Before `f161f29`: the full run lost two vitest workers (0xC0000409, the known local flake) in `modes.test.ts` (daemon) and `sign-in.test.ts` (oauth); no test failed, and both files passed when rerun. CI run 51277322253 on `8e7f7a7` failed on ubuntu (the -0 bug); run 51279485268 on `f161f29` green on all six jobs including macOS. Run 51276778993 on `c5e8f95` was also green on all six, the first macOS result since `aa44265`. Nothing tried against Google.
- Left off at: M4-T02 part 4 (Drive and Docs).
- Decisions: DECISIONS.md "Gmail in the daemon (M4-T02, part 3b)". No new dependencies.

### 2026-12-23 overnight loop, pass 11
- Did: M4-T02 part 3a (`d7c0095`): `GmailConnector`, read only, on a scripted mailbox: the last 30 days, then changes by history id; messages as plain text with people, thread, labels, and attachment names. Part 3 was split; the daemon wiring is 3b. `GoogleClient` now takes a fixed address per endpoint.
- Verified by: `pnpm check` 1817 passed, 36 skipped. A local `pnpm test:coverage` run lost a vitest worker (0xC0000409, the known local flake) in `isolation.test.ts`, which passed alone; the coverage floors were met on CI's ubuntu. e2e not run locally (no UI or daemon change), green on CI. CI run 51275802358 on `d7c0095`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS still queued for a runner, so not confirmed there. Nothing tried against Google. Gmail API facts read from Google's pages.
- Left off at: M4-T02 part 3b.
- Decisions: DECISIONS.md "Reading Gmail (M4-T02, part 3a)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 10
- Did: M4-T02 part 2b-2b (`0d723b4`): the calendar feed and file connector can be configured (provider `ics`). The feed's address is stored sealed like a token, a file needs nothing; new route that checks any connector's health; `connect` asks for an address or checks the file; RUNBOOK steps for Google, Outlook, and iCloud addresses (menu names from memory, not checked on the live sites).
- Verified by: lint, typecheck, boundary, em dash, and secret checks; `pnpm test:coverage` 1786 passed, 36 skipped, floors met; e2e 20/20. By hand with the real daemon and command in a scratch install: file ok, Google's public holiday feed ok, localhost refused, address removed. CI run 51272557978 on `0d723b4`: green on ubuntu, Windows, e2e, gitleaks, and audit; macOS still queued for a runner after 10 minutes, so not confirmed there. macOS has not run since `aa44265`: read the macOS job of the newest run.
- Left off at: M4-T02 part 3 (Gmail).
- Decisions: DECISIONS.md "Calendar feed and file in the daemon (M4-T02, part 2b-2b)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 9
- Did: M4-T02 part 2b-2a (`14f479a`): `IcsConnector`, which reads a calendar feed (https only, no private addresses, size and redirect limits) or file and works out new, changed, and deleted events from a snapshot on disk that the cursor names. Part 2b-2 was split; the daemon wiring is 2b-2b. `readIcs` now limits text lengths and names the events it is unsure about.
- Verified by: `pnpm check` 1777 passed, 36 skipped; audit clean at high. `pnpm test:coverage` floors met. e2e not run locally (no UI or daemon change), green on CI. CI run 51270137995 on `0c86306` (which includes `14f479a`): green on ubuntu, Windows, e2e, gitleaks, and audit; macOS still queued for a runner after 10 minutes, so not confirmed there: read the macOS job of the newest run. The run before it, 51269214065 on `14f479a`, failed on Windows in `job-manager.test.ts` (job chat): a 1 s default wait in the test, now 10 s (`0c86306`). Tried once by hand on a public Google holiday feed over real DNS and https: 21 events, none on the second read. No Outlook or iCloud feed yet.
- Left off at: M4-T02 part 2b-2b.
- Decisions: DECISIONS.md "Calendar feed and file connector (M4-T02, part 2b-2a)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 8
- Did: M4-T02 part 2b-1 (`aa44265`): `packages/connectors/ics`, a reader for iCalendar files (events, repeating rules, changed and cancelled occurrences, time zones including Outlook's, limits against hostile files). Part 2b was split; the connector and its wiring are 2b-2. `ical.js` was tried and rejected: one bad rule hung it for over 10 s.
- Verified by: `pnpm test:coverage` 1708 passed, 36 skipped, floors met. After that run came a type fix, a limit on long repeating events, and one more test: the package's 61 tests, lint, typecheck, boundary, em dash, and secret checks passed on the final code; audit clean at high. e2e not run locally (no UI or daemon change). CI run 51267570948 on `aa44265`: green on all six jobs, macOS included, which also confirms M4-T02 parts 1b (`6f630f5`) and 2a (`7c5222c`) there. Hand-written files only, no real calendar export.
- Left off at: M4-T02 part 2b-2.
- Decisions: DECISIONS.md "Reading calendar files (M4-T02, part 2b-1)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 7
- Did: M4-T02 part 2a (`7c5222c`): the Google Calendar connector reads events. Main and ticked calendars (at most 10), 30 days back to 180 ahead, then only changes and deletions, with a full listing every 7 days. Part 2 was split; 2b is the ICS fallback.
- Verified by: `pnpm check`: lint, typecheck, boundary, em dash, and secret checks clean, but its test step failed on a killed vitest worker (0xC0000409, the known local flake, in `oauth/src/session.test.ts`; no test failed). `pnpm test:coverage` right after ran everything: 1648 passed, 36 skipped, floors met. `pnpm test:e2e` 20/20. CI run 51264137163 on `7c5222c`: ubuntu, Windows, e2e, gitleaks, and audit green; macOS was still queued after about 12 minutes (no runner), so the docs push after it replaced that run. Not tried against Google.
- Left off at: M4-T02 part 2b.
- Decisions: DECISIONS.md "Reading Google Calendar (M4-T02, part 2a)" and "Verified external facts". No new outside dependencies.

### 2026-12-23 overnight loop, pass 6
- Did: M4-T02 part 1b (`6f630f5`): `packages/connectors/google` (client, calendar `health`), browser sign-ins in the daemon (routes, one at a time, sign-out that revokes only when no other connector shares the Google project), client secret storage, the `connect` command for both kinds of connector, the owner's steps for a Google client id in RUNBOOK.
- Verified by: lint, typecheck, boundary, em dash, and secret checks clean; `pnpm test:coverage` 1634 passed, 36 skipped, floors met; `pnpm test:e2e` 20/20; audit clean. The command by hand on Windows with a scratch daemon and the real keychain (entries removed after): it printed Google's sign-in address (not opened), and `--remove` worked. That run showed Node crashing at the command's `process.exit`; fixed. CI run 51260352926 on `6f630f5`: ubuntu, Windows, e2e, gitleaks, and audit green; macOS was still queued after 13 minutes (no runner), so the docs push after it replaced that run. Check the macOS job of the latest run before calling part 1b green everywhere.
- Left off at: M4-T02 part 2 (Calendar `fetchSince`).
- Decisions: DECISIONS.md "Sign-in wired into the daemon (M4-T02, part 1b)" and "Verified external facts". No new outside dependencies.

### 2026-12-23 overnight loop, pass 5
- Did: M4-T02 part 1a (`08d2f58`): `packages/connectors/oauth`, the browser sign-in shared by later connectors. Part 1 was split; 1b wires it into the daemon.
- Verified by: `pnpm check` clean on the first run (1600 passed, 36 skipped), `pnpm audit --audit-level high` clean. CI run 51257692545 on `08d2f58`: all six jobs green, macOS included. `pnpm test:e2e` not run locally (no UI or route change).
- Left off at: M4-T02 part 1b.
- Decisions: DECISIONS.md "OAuth sign-in package (M4-T02, part 1a)" and "Verified external facts". No new outside dependencies.

### 2026-12-23 overnight loop, pass 4
- Did: M4-T01 part 3 (`444450a`, `58c5737`): `connectors` in the workspace config, provider factories, connector and token routes, the `connect` command.
- Verified by: `pnpm check` clean (1552 passed, 36 skipped; 1558 with the coverage run after the fix), `pnpm test:e2e` 20/20, `pnpm audit --audit-level high` clean. The command by hand on Windows with a scratch daemon, the real keychain (entries removed after), a piped fake token, and the connector off: stored, removed, "not running" message, value in no file or log. CI run 51255043347 on `58c5737`: all six jobs green, macOS included. The first push (run 51254093435 on `444450a`) failed on ubuntu only on the daemon's coverage floor (branches 80.7%, floor 85%): the command's prompt had no tests. Fixed by testing it and keeping only the entry point (`connect-main.ts`) out of coverage.
- Left off at: M4-T02 part 1 (Google sign-in).
- Decisions: DECISIONS.md "Connector config and tokens (M4-T01, part 3)". No new outside dependencies.

### 2026-12-23 overnight loop, pass 3
- Did: M4-T01 part 2 (`593f7b8`): `GitHubConnector` with `health` and an incremental `fetchSince`.
- Verified by: `pnpm check` clean on the first run (1537 passed, 36 skipped). Live without a token, by a throwaway script: two full rounds on `VinGuar/DeskOs`, and most of one on `vercel/ms` until the script's own request limit stopped it. CI run 51252107441 on `593f7b8`: all six jobs green, macOS included. `pnpm test:e2e` not run locally (no UI or route change).
- Left off at: M4-T01 part 3 (config and token wiring).
- Decisions: DECISIONS.md "GitHub sync (M4-T01, part 2)". No new dependencies.

### 2026-12-22 overnight loop, pass 2
- Did: M4-T01 part 1 (`e261d6b`): `packages/connectors/github`, a GET-only REST client and typed endpoints for PRs, reviews, issues, commits, workflow runs, statuses, deployments. `packages/connectors/*` added to the workspace and to the vitest and coverage globs.
- Verified by: `pnpm check` clean on the first run (1520 passed, 36 skipped). Every schema also parsed live answers for the public repository `cli/cli`, without a token. CI: run 51249765074 on `84fd8ff`: ubuntu, Windows, e2e, gitleaks, audit green, macOS still waiting for a runner when the docs push replaced it; the only code since macOS was last green (run 51246651708 on `e261d6b`, which also proves the diff fix there) is a Linux-only test. Runs 51246651708 and 51248272601 failed on ubuntu in `os-linux/src/real-desk.test.ts` under openbox: a window opened while openbox was still starting was never mapped (a longer wait did not help). Setup now opens throwaway windows until one is mapped (`84fd8ff`); green once so far, so look there first if that suite fails again. `pnpm test:e2e` not run locally (no UI or route change).
- Also: fixed the openbox test setup in the Linux desk suite (first guess, a slow start and a longer wait, was wrong).
- Left off at: M4-T01 part 2.
- Decisions: DECISIONS.md "GitHub client (M4-T01, part 1)" and "Verified external facts". No new outside dependencies.

### 2026-12-22 overnight loop, pass 1
- Did: finished the interrupted CI guard for the mac helper (`a7329c5`). Found why Windows CI failed twice at `job-routes.test.ts:172`: the diff was refused for a moment after a job reached review. Fixed in `JobManager.diff` with a deterministic test (`ac8aa22`). Flipped M3-T02, M3-T04, M3-T05.
- Verified by: the new test failed with the same `JobBusyError` before the fix and passes after. Lint, typecheck, boundary, em dash, secret scan clean. No local full test run was clean: before the fix 6 of 1530 tests failed, after it 8 of 1531 did (run as two shards), different tests, nearly all timeouts on a loaded machine; every failing file passed when rerun on its own or with 3 workers. CI run 51243349714 on `ac8aa22`: five green including ubuntu and Windows, macOS cancelled (no runner). `pnpm test:e2e` was not run locally; the CI e2e job is green.
- Left off at: starting M4-T01.
- Decisions: DECISIONS.md "Diff while a run winds down", and the guard under "mac adapter (M3-T02)". No new dependencies.

### 2026-12-22 session 9 (Linux adapter, part 2)
- Did: `packages/adapters/os-linux/src/real-desk.test.ts` and `helper/window.fixture.py`: the real `helper.py` and `LinuxOsAdapter` on a private Xvfb display, plus the shared contract suite there. CI's ubuntu job apt-installs `xvfb libxtst6 libxrandr2` and sets `DESKOS_REQUIRE_X=1` so a missing piece fails instead of skipping. `createSystemOsAdapter` returns `LinuxOsAdapter` on Linux. RUNBOOK (Linux modes, troubleshooting) and TESTING (the automated list) updated.
- Verified by: run for `e7c6371`: ubuntu check green, so `helper.py` passed every Xvfb test on its first run against a real X server (monitors, bare window list, placing, focus, close, a mode run twice, hotkey grabs and BadAccess, an XTest key press, the contract). Windows check failed once in `apps/daemon/src/job-routes.test.ts:172` (the diff route gave no diff), which this push did not touch; it passed five times in a row locally. Watch for it again before calling it a flake. `pnpm check` green on Windows apart from the known agent-runner timing flake, which passed alone.
- Then: the same suite under openbox on a second Xvfb display (EWMH: frames, focus, `_NET_CLOSE_WINDOW`, a second desktop); CI installs openbox. Docker was not used (the owner asked why; CI covers it). Not covered: GNOME and KDE, which only a real Linux desktop shows.

### 2026-12-22 session 8 (Linux adapter, part 1)
- Did: M3-T04 part 1, `packages/adapters/os-linux`: a python3 helper for X11 (`helper.py`: RandR, EWMH, `_NET_MOVERESIZE_WINDOW`, desktops, `XGrabKey` with detectable auto-repeat), Desktop Entry and mimeapps.list parsing, launch planning (folders, 15 terminals, browsers with new-window flags, apps by menu name, id, program, or path), window rules, the adapter with per-session capabilities (X11, Wayland, none), a scripted desk. Not wired into `os-system` yet. The mac adapter's CI run (51219107547) got no macOS runner; the push of this work runs it again.
- Verified by: 98 tests on the scripted desk (they caught `nice -n 5 app` read as program `5`), `pnpm check` (1494 passed, 10 skipped), the helper's no-libX11 exit on Windows Python. A read-through of `helper.py` against Xlib's structures found no layout errors and added: one hotkey per press (key repeat), no menus or tooltips as windows without a window manager, `XRRUpdateConfiguration` on screen changes. Not run against X yet: Docker Desktop was started for it and quit before it was ready, to stop at the owner's break.
- Decisions: DECISIONS.md "Linux adapter (M3-T04)", a spec deviation (no wmctrl), a dependency line (python3, libX11, libXrandr; notify-send optional), Linux facts in "Verified external facts".

### 2026-12-22 session 8 (mac adapter)
- Did: `@deskos/os-helper` (`241ecea`): the helper protocol, client, and session the Windows adapter used inline, now shared. M3-T02, `packages/adapters/os-mac`: an Objective-C helper (`helper.m`: NSScreen, CGWindowList, the Accessibility API, NSWorkspace, Carbon hotkeys), built with clang on first use and cached by hash; the adapter's decisions (launch planning, which window, reuse, re-placing, Accessibility prompts and messages, hotkey labels in Mac terms); `createSystemOsAdapter` returns it on macOS. Research recorded in DECISIONS.md "Verified external facts" (read, not yet run on a Mac).
- Verified by: 95 tests on a scripted Mac desk (they caught a window argument named `id`, which the protocol's request id overwrote; renamed `window`), the adapters suite (238 passed), tsc and Biome. A read-through of `helper.m` found booleans boxed as numbers (1 or 0), which the adapter's schemas would refuse; fixed with `DKBool`. Not compiled here (Windows): the macOS CI job is the first build.
- Decisions: DECISIONS.md "mac adapter (M3-T02)", a spec deviation (no Hammerspoon or Rectangle; no Spaces), a dependency line (Apple's Command Line Tools on the owner's Mac).

### 2026-12-22 session 8 (Windows adapter)
- Did: M3-T07 checklist written (`448e103`). M3-T03, `packages/adapters/os-windows`: a Windows PowerShell helper compiling a small C# class (Win32 calls only), a client for its JSON lines, and the adapter that decides what to start, which window is the new one, where it goes, and when to reuse one. `registerHotkey` became async and adapters can `close()`; `createSystemOsAdapter` picks the Windows adapter on Windows; the daemon closes the adapter it made.
- Verified by: `pnpm check` (1290 tests, 4 opt-in skipped), `pnpm test:e2e` 20/20, the contract suite on the real adapter, `DESKOS_DESK_TESTS=1` real-desk tests, and an end-to-end run of a real daemon on this desk (TESTING.md D1 to D11, Windows column). Found and fixed on the way: hotkey messages said "Meta" instead of "Win".
- Decisions: DECISIONS.md "Windows adapter (M3-T03)" and its spec deviation and dependency lines (Windows PowerShell 5.1 and .NET Framework 4, part of Windows; `fast-check` as an os-windows dev dependency).
- CI: run 51211260072 on `1ff3eba` green on all six jobs (macOS got a runner again), so M3-T03, M3-T06, and M3-T07 flipped. The demo daemon now runs the new code with three harmless modes (folders, terminal, Notepad, one web page; Project desk on Ctrl+Alt+Shift+1).

### 2026-12-22 session 8 (UI redesign)
- Did: the owner's UI redesign. Left sidebar instead of the top bar; Home is the full-page chat (the Chat view is gone, the panel stays); "Agent" switch replaces "Make this a job"; a safe markdown renderer (React elements only); tool steps described as sentences and grouped; job page with a status card holding the decision and tabs Conversation, Changes, Details; grouped jobs list; approval cards; new stylesheet with light and dark tokens and inline SVG icons. Ask prompt now says agents cannot run commands or tests. Note view drops a first heading that repeats the title.
- Verified by: `pnpm check` (1170 tests, 2 skipped), `pnpm test:e2e` 16/16, `pnpm audit --audit-level high` (no high), screenshots of every view in both themes.
- Decisions: DECISIONS.md "UI redesign (owner's request)", one spec deviation (no separate Chat view), Biome `noDescendingSpecificity` off for CSS. No new dependencies.
- Then: CI run 51188170916 on `536eb40` green on all six jobs, so M2b-T03 to T06 and M3-T01 flipped and the M2 and M2b exits recorded. Pushed the redesign (`e8f7b64`; run 51199137452 green except macOS, cancelled). Built M3-T06's UI: Modes view, editor with screens and zones, hotkey recorder, Save current layout, results per window, palette entries, a result bar over other views; the e2e harness now runs on a fake two-screen desk.
- Verified by: `pnpm check` (1208 tests), `pnpm test:e2e` 20/20, screenshots of the Modes view, editor, palette, and result bar in both themes.
- Decisions: DECISIONS.md "Modes UI (M3-T06)". `@deskos/os-fake` added as an `apps/web` dev dependency (workspace package).

### 2026-12-22 session 7 (real-machine checks)
- Did: at the owner's request, ran the M2 and M2b real-machine checks and the M2 exit demo on this Windows machine (throwaway Node project, three haiku jobs, under 2 cents). Fixed four problems they found: agents inherited the owner's Claude allow rules (now `--setting-sources ""`), `system/permission_denied` lines parsed as malformed, approvals decided together raced each other's delivery (now one per repository), and the real daemon could not load pack-swe or take `-- --port`.
- Verified by: TESTING.md checklist items with results; regression tests for each fix; `pnpm check`.

### 2026-12-22 session 7 (continued)
- Did: M2b-T04 Ask UI, M2b-T05 job chat, M2b-T06 grounding evals (`packages/evals`, `pnpm eval`) and the F13 AC e2e. M3-T01 layout resolver with fast-check properties. M3-T05 `@deskos/os-contract` suite, run on the fake and system adapters. M3-T06 part 1: `listWindows` on the adapter, `activateMode`, `captureLayout`, `ModeStore`, daemon `DeskModes` (hotkeys across workspaces, audit, `mode.activated`) and mode routes; part 2: client methods. The UI is not built yet.
- Verified by: `pnpm check` green before each commit; daemon, core, and adapter suites (924 tests) after M3-T06 part 1. CI run 51173384579 on `ab64482`: five jobs green, macOS cancelled.
- Left off at: M3-T06 UI (modes view, editor, palette entries, activation report).
- Decisions: DECISIONS.md "Ask UI (M2b-T04)", "Job chat (M2b-T05)", "Ask grounding evals (M2b-T06)", "Layout resolver (M3-T01)", "OsAdapter contract suite (M3-T05)", "Modes (M3-T06)". New dev dependency: fast-check.

### 2026-12-22 session 7
- Did: CI run 51157780623 failed on Windows from two test races (chat cancel before the first delta, job restart before the session id); fixed and run 51162811523 went green on all six jobs, so M2-T05, M2-T06, M2b-T01, M2b-T02 flipped to done. Then M2b-T03: proposal blocks in answers (note, work item, job form, reply draft into Approvals) that run only on the owner's accept, `Vault.createPlain`, `replyTarget` on context sources, secret redaction for everything Ask sends or stores, the 35-case injection corpus in testkit, chat bypass hunt. Redaction added to mutation testing.
- Verified by: `pnpm check` (1009 tests), `pnpm test:coverage`, Stryker on the redaction module (99.1%). CI pending for M2b-T03.
- Left off at: M2b-T03 pushed, waiting on CI.
- Decisions: DECISIONS.md "Ask proposals, redaction, and injection corpus (M2b-T03)". No new dependencies.
### 2026-12-22 session 6
- Did: M2-T06 run 51150884043 green except macOS (cancelled by GitHub in the queue). Built M2b-T01: chat model contract, Claude CLI chat model with every tool off (flags verified from the docs, fail closed when the CLI offers a tool), conversation store, engine with the AI switch, testkit `FakeChatModel`, workspace `ai` config, runtime wiring, chat routes. Moved the line reader and event queue from the agent runner to `util/`. Then the job queue honors the AI switch (employer workspaces need `ai.enabled` to run agents). Then M2b-T02: context sources for notes, work items, jobs; budget; data sections; citations.
- Verified by: `pnpm check` (939 tests), `pnpm test:coverage` (floors met), on Windows.
- Decisions: DECISIONS.md "Ask chat engine (M2b-T01)", "Ask context sources (M2b-T02)", and new verified CLI facts. No new dependencies.

### 2026-12-22 session 5
- Did: pushed M2-T02. Reviewed the uncommitted M2-T03 work from session 4 and fixed: a lost queue wakeup, a runner or diff error leaving a job stuck in `running`, cancel racing a finishing run, cancel leaving its approval in the inbox, an approval granted during the kill switch leaving the job stuck, a crash between parking and asking, the cost limit applied per run instead of per job, `max_tokens` never enforced, approve after a pre-run limit skipping the run. Wired `JobManager` into `WorkspaceRuntime` (`jobQueue`) and the kill switch. Added `PathGate` after tests showed Windows renames failing for 3 s under polling reads. Bumped vite for a critical advisory that failed CI audit.
- Verified by: `pnpm check` (751 tests), `pnpm test:coverage` (floors met; job manager 92% statements, 87% branches), `pnpm test:e2e` 7/7, `pnpm audit --audit-level high`, job suites run 10 times without a flake, the PathGate stress test failing without the gate on Windows. CI run 51132820746 on `e2f0408`: ubuntu, Windows, e2e, gitleaks green, macOS cancelled, audit failed (fixed).
- Then: CI run 51139642322 green on `319a3ab` (M2-T01 to T03 done; a Windows-only race in the deferred approval path was found by CI and fixed with a deterministic test). Built M2-T04: job API, vocabulary route, ui-core client, queue and review views, e2e. Fixed the scratch provider counting a trailing line break as a line.
- Then: M2-T04 green (run 51144118727). Built M2-T05: post-run test command (workspace default or owner-set per job), run in the sandbox after a successful agent run, result on the job and output tail in the log, Tests section on review, Windows `.cmd` route through `cmd.exe` with refused metacharacters. Found while building: Windows env names need case-insensitive lookup; a bare program name must never resolve from the sandbox folder.
- Verified by: `pnpm check` (810 tests), coverage floors, `pnpm test:e2e` 10/10, `pnpm audit --audit-level high`, all on Windows.
- Then: M2-T05 CI green except macOS, which sat in GitHub's queue (run 51147801307); pushed M2-T06 on top for a fresh run. Built M2-T06: approve asks through the gate, provider `prepare` / `deliver`, pack-swe merge (fast-forward only, target merged in first when it moved, conflicts abort), hooks off for DeskOS git calls, Approval section on review.
- Left off at: M2-T05 and M2-T06 pushed, CI pending.
- Decisions: DECISIONS.md "Job state machine, limits, and recovery (M2-T03)" rewritten. No new external dependencies; `@deskos/pack-swe` added as a daemon dev dependency; vite 8.3.3 to 8.4.5.

### 2026-12-01 session 4 (continued)
- Did: M1-T06 (`SecretStore`, `Keychain`, `@deskos/keychain` over `@napi-rs/keyring`, connector contract, `ConnectorHost`, `FakeKeychain`, `FakeConnector`), M1-T07 (daemon: Hono plus `ws` on node:http, token, host and origin checks, API, WebSocket, `WorkspaceRuntime`, kill switch), M1-T08 (ui-core and `apps/web`, Vite 8, React 19, Playwright e2e and CI job), M1-T09 (`OsAdapter`, `os-fake`, `os-system`), M1-T10 (isolation suite, zero-connector workspace; runtime now owns vault, index, jobs), M1-T11 (`pack-hello`, pack toggle suite).
- Found and fixed: Biome turning `
` in template literals into raw line breaks (broke raw HTTP refusals); Hono `bodyLimit` needing global Request override (moved the cap to the node layer and kept globals untouched); a gitleaks false positive on the RFC 6455 sample nonce; an interval-trigger test racing the creation-time run.
- Verified by: `pnpm check` (625 tests), `pnpm audit --audit-level high`, Playwright 7/7 four times, local gitleaks (release binary, checksum verified), real-keychain tests and a real-process daemon smoke run on Windows. CI: M1-T06/T07 code green on all three OSes across runs 46736742665 and 46739641436 (macOS cancelled by GitHub once, gitleaks false positive once).
- Left off at: M1 complete (run 46742527891). Adding coverage floors and mutation testing.
- Decisions: DECISIONS.md entries for M1-T06 to M1-T09 plus web UI (M1-T08). New dependencies: `@napi-rs/keyring`, `hono`, `@hono/node-server`, `ws`, `react`, `react-dom`, `vite` (shared with vitest), `@playwright/test`. One spec deviation: secrets sealed in a per-workspace file with the key in the keychain.

### 2026-12-01 session 4
- Did: picked up uncommitted M1-T04 work from session 3 (not recorded in HANDOFF). Reviewed it; fixed a gap where a caller could edit a submitted request's params in memory after submit (inbox would show something other than what was hashed); fixed a flaky 10 ms sleep in a gate test. Pushed, CI green, M1-T04 done. Then M1-T05 pack host: `definePack`, `PackCatalog`, typed extension points (`panel`, `command`), `PackHost` with per-feature load/unload, namespacing, approvals facade, connector needs, register timeout, vocabulary.
- Verified by: `pnpm check` (481 tests) and `pnpm audit --audit-level high` on Windows; new suites run 15 times under coverage instrumentation without a flake. CI run 46732003561 green for M1-T04.
- Left off at: M1-T05 green (CI run 46734962336), starting M1-T06.
- Decisions: DECISIONS.md "ApprovalGate and audit log (M1-T04)" additions and "Pack host (M1-T05)". No new dependencies.

### 2026-11-24 session 3
- Did: M1-T03. Event bus (`events/`), triggers with DST handling (`scheduler/triggers.ts`), persistent `Scheduler` with run markers, interrupt policy, misfire policy, retries, timeout, concurrency cap, pause/stop. Pulled `KeyedLock` out of `JobRepository`. Found and fixed a race where pause during the marker write handed the handler an already aborted signal.
- Verified by: `pnpm check` (358 tests) and `pnpm audit --audit-level high` on Windows; scheduler suite run 10 times without a flake. CI run 45526634180 green on ubuntu, macOS, Windows, gitleaks, audit.
- Left off at: starting M1-T04.
- Decisions: DECISIONS.md "Event bus and scheduler (M1-T03)", including the 2026-11-24 refinements. No new dependencies.

### 2026-11-05 session 2
- Did: first push to GitHub (merged its initial LICENSE/README commit). First CI run failed on gitleaks (fake key false positive) and macOS (`/private/var` temp path); fixed, second run green on all jobs. M0 marked complete. M1-T01 part 1. `packages/core/src/storage/` (atomic write, JsonStore, JsonlLog) and `packages/core/src/vault/` (frontmatter, naming, schema registry, Vault). Added `zod` and `yaml` to core, testkit as core devDependency.
- Then M1-T01 part 2: NoteIndex (MiniSearch), snapshot, reconcile, VaultWatcher (fs.watch recursive), JsonlLog daily rotation. `.env.example` and env ignore test.
- Then M1-T02: core note schemas, NoteRepository, JobRepository. First CI run failed on macOS (FSEvents startup race in the watcher test); fixed with `rescanOnStart`. Added `docs/HANDOFF.md`.
- Verified by: CI runs 42082959833 (M0), 42084790274 (M1-T01), 42087947882 (M1-T02), green on ubuntu, macOS, Windows, gitleaks, audit.
- Left off at: starting M1-T03.
- Decisions: vault file format and path rules, operational storage, core-testkit cycle, first push and CI fixes, MiniSearch, fs.watch, env files. See DECISIONS.md 2026-11-05 entries.

### 2026-10-07 session 1
- Did: M0-T01 through M0-T06. Monorepo scaffold, docs, CI workflow, testkit, boundary check, em dash check, secret scanner + pre-commit hook + gitleaks job, fixture hygiene test.
- Verified by: `pnpm check` and `pnpm audit --audit-level high` on Windows.
- Decisions: Node 22 floor, Biome, TS 7 source-only packages, stricter boundary check, two-layer secret scan, audit policy.
