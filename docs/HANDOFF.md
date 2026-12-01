# Handoff
Last updated: 2026-12-01, Claude Code session 4, after: M1-T04 pushed, CI pending.

Short "resume here" file. Rewrite it after every finished step (code pushed, CI result in, task flipped, blocker hit), not just at session end. Keep it under about 100 lines: history goes in PROGRESS.md, rationale in DECISIONS.md.

## Resume here
- Done so far: M0, M1-T01, M1-T02, M1-T03 (last green CI: run 45526634180 on `6057997`).
- Active task: M1-T04 ApprovalGate, PendingAction, Approval, append-only audit log. Code complete and green locally (435 tests), pushed, waiting on CI.
- Next step: check CI for the M1-T04 commit. Green: flip TASKS to [x] with the run id, update PROGRESS, start M1-T05 (pack host). Red: read annotations, fix, push once.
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
- PowerShell shows pnpm stderr as `NativeCommandError` noise. Check the real output and exit code.
- pnpm warns about a core/testkit workspace cycle. Expected, see DECISIONS.md.
- The pre-commit hook runs the secret scan on staged files; it prints `scan-secrets: ok` on commit.

- Tests that wait on real disk writes: poll a condition, never a fixed short sleep (a 10 ms sleep flaked under load in session 4).

## Open questions for the owner
- Repo is public; plan default was private. Keep public?
- Move the repo out of OneDrive? (OneDrive can lock files.)
