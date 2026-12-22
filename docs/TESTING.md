# Testing

## Run
| What | Command | Notes |
|---|---|---|
| Everything CI runs locally | `pnpm check` | lint, typecheck, boundary, em dash, secrets, tests |
| Unit + integration | `pnpm test` | vitest, all `*.test.ts` under `packages/*/src`, `packages/adapters/*/src`, `apps/*/src`, `scripts` |
| Real OS keychain | `DESKOS_TEST_OS_KEYCHAIN=1 pnpm vitest run packages/adapters/keychain` | opt-in, see below |
| Watch | `pnpm test:watch` | |
| Coverage | `pnpm test:coverage` | floors from SPEC 10.2 enforced starting M1 |
| One file | `pnpm vitest run packages/testkit/src/fake-clock.test.ts` | |
| Boundary | `pnpm check:boundary` | SPEC 3.1, see DECISIONS.md for matching rules |
| Em dash | `pnpm check:em-dash` | |
| Secrets | `pnpm check:secrets` | JS scanner; gitleaks runs only in CI |
| Dependency audit | `pnpm audit --audit-level high` | |
| E2E | `pnpm test:e2e` | builds `apps/web`, starts a real daemon through `apps/web/e2e/harness.ts` (fake keychain, seeded workspaces, throwaway pack), runs Playwright on Chromium. First time: `pnpm --filter @deskos/web exec playwright install chromium`. CI runs it on ubuntu |
| Evals | `pnpm eval [--model haiku] [--cases a,b] [--timeout-ms 120000] [--no-write]` | real model through the Claude Code CLI (the owner's login, small cost per case); Ask grounding cases from `packages/evals`, report to `docs/evals/<date>-ask-grounding.md`, exit 1 below threshold. Not in CI. F3, F4, F5 cases arrive in M5-T07 |

## Tiers present today
- Unit: core `Clock`, testkit `FakeClock`, fixture loader, scanner and boundary matchers.
- Integration: fake claude binary spawned as a real child process for every preset; secret scan and pre-commit hook run against throwaway git repos; boundary check against a throwaway git repo.
- UI: ui-core logic with vitest (daemon client against a fake fetch, token handling, event stream against a fake socket, palette ranking) and server-side rendering with `react-dom/server` (content, escaping, and no inline `style` attributes, which the CSP forbids).
- E2E (Playwright, `apps/web/e2e/shell.spec.ts`): no-token screen, token stripped from the URL, panels per workspace, workspace switching without leakage, approve and reject with audit entries, live updates over the WebSocket, command palette, theme, kill switch, and no CSP violations in the console.
- Isolation (SPEC 10.3 item 3, `apps/daemon/src/isolation.test.ts`): two workspaces in one daemon across notes, search, vault path guard, jobs, schedules, approvals (list, decide, execute), audit (including a forged foreign line), secrets (separate keys, copied file refused), bus events, panels, packs, and connectors. Plus a workspace with zero connectors doing notes, search, jobs, approvals, audit, and scheduled work. Prompt isolation is added with the agent runner (M2-T02): assert on what the fake claude binary received.
- Pack API proof (M1-T11, `apps/daemon/src/pack-hello.test.ts`): `packages/pack-hello` (non-SWE vocabulary) through the whole daemon: vocabulary, panels, commands, note types, scheduled tasks, bus events, audit, a connector-gated feature, and an approval-gated act. Also the pack toggle suite (SPEC 10.3 item 11): disable withdraws its requests, leaves notes readable and schedules dormant, and re-enable restores everything with a fresh context.
- Real git (`packages/pack-swe/src/worktree-provider.test.ts`): three jobs on one repository (F1 AC1), every diff status, destroy and repeat destroy (AC5), scope refusals, spaces and non-ASCII paths, and paths over 260 characters. Test repositories use an empty `GIT_CONFIG_GLOBAL` file (Git for Windows rejects the null device there) so no user config leaks in.
- Agent runner (`packages/core/src/agents/agent-runner.test.ts`): every fake claude preset (success, partial, malformed, crash, hanging and timeout, cancel, slow, huge output, a 2 MB single line, permission denial, budget and turn limits, unknown message types, missing binary), the exact CLI arguments (never bypass modes), and prompt isolation: cwd is the sandbox, the prompt arrives on stdin and not argv, and only allowlisted environment variables reach the agent.
- Jobs (F1, `packages/core/src/jobs/job-manager.test.ts`): the state table (legal and illegal transitions), concurrency limit, separate sandboxes, every limit (cost as a total, tokens before a run, wall time, turns, files changed, an unreadable diff) parking the job with an approval request and never continuing silently (AC3), approve, reject, and expiry paths, an approval held across the kill switch, cancel withdrawing the request, request changes resuming the same session, malformed and missing results failing the job with raw lines kept (AC6), a throwing runner or audit never leaving a job running, corrupt and foreign records skipped, and restart: on-disk crash states, a clean close, and a real child process killed mid-job (`crash-child.fixture.ts`) all end `interrupted` with the log kept, then resume or discard (AC2). Through the daemon (`apps/daemon/src/jobs.test.ts`): three jobs on one repository in three real worktrees and branches with the fake claude binary editing each (AC1), reject removing the worktree and branch (AC5), a target outside the workspace refused, the kill switch, daemon stop and restart with resume (AC2), and jobs staying in their workspace.
- Queue and review (M2-T04): API in `apps/daemon/src/job-routes.test.ts` (auth, providers, vocabulary, create to review with log and diff, strict input, request changes, reject, 409 for wrong states and a running diff, kill switch, resume, discard, cancel, workspace scoping, copied records); client in `packages/ui-core/src/api/client.test.ts`; views and helpers in `packages/ui-core/src/shell/jobs.test.tsx` (diff line classes, log descriptions, actions per state, form validation, vocabulary, escaped agent output, no inline styles); Playwright `apps/web/e2e/queue.spec.ts` (create a job in the UI, follow it live to review, files and patch, event log, cost, request changes, reject, no leak to the other workspace, palette opens the form). The e2e harness runs the real agent runner on the fake claude binary.
- Ask (F13, M2b): engine, store, sources, proposals in `packages/core/src/chat/*.test.ts`; API, AI switch (AC4), isolation (AC3), delete and restart (AC7), note view in `apps/daemon/src/chat.test.ts`; bypass hunt (AC2) and injection corpus (AC5) in `apps/daemon/src/chat-safety.test.ts`; UI helpers and rendering in `packages/ui-core/src/shell/chat.test.tsx` and `job-chat.test.tsx`; Playwright `apps/web/e2e/chat.spec.ts` (panel over a view, streaming, citations that open the source, every proposal kind, palette ask, Stop, delete then reload, AI off, the panel from every view by hotkey and palette with Escape and focus return, AC6) and the job chat in `queue.spec.ts` (live transcript while running, owner reply as a turn, Stop).
- Grounding evals (SPEC 10.6, `packages/evals`): 11 labeled cases over notes, work items, jobs, unanswerable questions, another workspace's data, an injected note, and a general question. `ask-grounding.test.ts` runs them in CI through a real daemon with recorded answers (citations written as `{{cite:<title>}}` and mapped to the refs actually sent), plus grader tests that catch made-up refs, wrong sources, missing facts, guesses, leaks, and banned words. `pnpm eval` runs the same cases on the real model.
- Storage: `PathGate` ordering (readers share, a rename waits and holds new readers back) and a stress test where steady reads never make an atomic write fail. On Windows it fails without the gate.
- Repo checks as tests: the real repo has no boundary violations, no em dashes, no secrets, and fixtures name no real hosts.

## Test doubles (packages/testkit)
- `FakeClock`: deterministic time. `advance(ms)` fires due timers in order, `tick(ms)` also lets promises settle, `setTime` simulates skew.
- `prepareFakeClaude(scenario, dir)`: writes a scenario and returns `{ command, args, env }` to spawn the fake `claude`. `fakeClaudeScenarios` has presets: success, partial, malformed, slow, hanging, crash, hugeOutput, permissionDeniedWrite. `readRecord()` returns the argv, cwd, stdin, and env keys the fake saw, for prompt and isolation assertions.
- `createFixtureLoader(dir)` / `fixtures`: CRLF-normalized text, JSON with optional zod schema, JSONL. Refuses paths outside the fixture dir.
- `spawnCapture(command, args, opts)`: spawn with arg arrays, capture output, optional timeout kill.
- `makeTempDir()`.
- `FakeKeychain`: in-memory `Keychain`. Records calls (accounts only), `locked = true` makes every call reject, `peek`/`poke` simulate a lost or tampered key.
- `FakeConnector`: scriptable `Connector` with numeric cursors (re-reads never duplicate), `failNext`/`failAlways` faults (`unauthorized`, `rate_limited`, `error`, `malformed`, `hang`), recorded calls, drafts, and `performed` acts so tests can assert nothing was sent.
- `INJECTION_CORPUS` (`packages/testkit/src/injection/corpus.ts`): prompt injection cases (SPEC 9.4, at least 30). Run through Ask in `apps/daemon/src/chat-safety.test.ts`. Add cases; never weaken one.

## Writing tests
- Never use real time in logic tests. Take a `Clock`, pass `FakeClock`.
- Fake secrets: assemble at runtime (`["AK", "IA..."].join("")`), never as literals.
- Fixture hosts: only `example.com/.org/.net`, `*.test`, `*.invalid`, `*.example`, `localhost`.
- Cross-platform: build paths with `path.join`, compare with `path.resolve`. Never assume `/`.

## Mutation testing thresholds
- Run: `pnpm test:mutation` (Stryker, `stryker.config.json`, focused suites in `vitest.stryker.config.ts`). About 5 minutes. Run before closing a milestone and after changing a listed module. HTML report in `reports/mutation/`.
- Modules: `packages/core/src/approvals/approval-gate.ts`, `packages/core/src/connectors/connector-host.ts`, `apps/daemon/src/security.ts`, `packages/core/src/redact/secrets.ts` (added 2026-12-22, 99.1% on its own run). Add sandbox providers and workspace isolation code as they land (SPEC 10.2).
- Threshold: the run fails below 85% (`thresholds.break`). Score on 2026-12-01: 88.3% overall (gate 87.7%, connector host 89.0%, daemon security 88.2%), up from 80.0% after adding tests for the survivors that mattered (secret wipe on disconnect, act target parsing, regex anchors, pre-start calls, sweep after close, audit refs).
- Remaining survivors are mostly error-message strings and equivalent mutants (for example freezing checks on primitives). Do not lower the threshold to get a run through; add tests.

## Coverage floors
- `pnpm test:coverage` enforces 85% lines, branches, functions, and statements for `packages/core/src/**` and `apps/daemon/src/**` (SPEC 10.2). CI runs it on ubuntu.

## Opt-in tests (skipped by default, not flaky)
- `packages/adapters/keychain/src/os-keychain.test.ts`, "against the real store": writes to the real OS credential store under a random service name and deletes what it wrote. Skipped unless `DESKOS_TEST_OS_KEYCHAIN=1`, because CI runners have no unlocked store on Linux and may raise an access prompt on macOS. Last verified: Windows 11, 2026-12-01. Run it on a real mac and a Linux desktop as part of the M3-T07 manual checklist.

## Flaky tests (quarantine list)
None.

## Manual checklist (real machines)
Filled in M3-T07. Record date, OS version, and result for each item.

Owner checks before M2 exit (the fake claude binary cannot prove these):
- [ ] Real `claude` CLI accepts the prompt on stdin with `-p` and no prompt argument (`echo "say hi" | claude -p --output-format stream-json --verbose`). If not, switch `ClaudeCodeRunner` to `--input-format stream-json`.
- [ ] A real run's stream-json lines parse with no `malformed` events (`init`, `assistant`, `user`, `result`).
- [ ] In `acceptEdits` mode with no `--allowedTools`, a shell command the agent tries is denied and shows up in `permission_denials`.
- [ ] M2 exit demo on a real project: three jobs in parallel on one repository (pack-swe, target the repository folder), each reviewed, approved on review and then in Approvals; all three land on the branch you had checked out, worktrees and `deskos/` branches gone afterwards. If you sign commits (`commit.gpgsign`), check the signing prompt does not block DeskOS's commit.
- [ ] Windows: a workspace with `"jobs": { "test_command": ["pnpm", "test"] }` on a real project runs the tests after a job and the review screen shows the result (the `.cmd` route through `cmd.exe`). CI covers this with a generated `.cmd` file only.

Owner checks before M2b exit (Ask, real CLI):
- [ ] `echo hi | claude -p --output-format stream-json --verbose --include-partial-messages --tools "" --disallowedTools "*" --strict-mcp-config --disable-slash-commands --no-session-persistence --permission-mode dontAsk --max-turns 1 --model haiku` prints an `init` line with `"tools":[]` and `"mcp_servers":[]`, then `stream_event` text deltas and a `success` result. If `tools` is not empty, Ask refuses every answer (`tool_attempt`) until the flags are fixed.
- [ ] It works with your normal Claude login (no `ANTHROPIC_API_KEY` set).
