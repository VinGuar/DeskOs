# Progress (last updated: 2026-12-01 by Claude Code session 4)

## Status
- Current milestone: M1 Core engine. M0, M1-T01 to M1-T04 complete (last green CI run 46732003561). M1-T05 code complete locally, CI pending.
- CI: `.github/workflows/ci.yml` on `https://github.com/VinGuar/DeskOs` (public). Runs on push to main and on PRs.
- Test summary: vitest 435/435 on all three OSes at M1-T04; 481 locally with M1-T05. Lint, typecheck, boundary, em dash, secret scan, gitleaks, audit clean. Coverage measured ad hoc with `pnpm test:coverage`, not gated in CI yet: approval-gate 98.5% statements / 96.3% branches, audit-log 100% / 95.7%, pack-host about 96% / 90%.

## What works (verified)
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

## In progress
- M1-T05 pack host: `packages/core/src/packs/` (`definePack`, `PackCatalog`, extension points, `PackHost`). Green locally (481 tests), waiting on CI. See `docs/HANDOFF.md`.

## Blockers
- None.

## Watching CI without gh
- `gh` is not installed. Public repo, so the REST API works unauthenticated (60 req/hr): `/repos/VinGuar/DeskOs/actions/runs?head_sha=<sha>`, `/actions/runs/<id>/jobs`, and `/check-runs/<job id>/annotations` for failure messages. Full job logs need auth. For gitleaks failures, run the gitleaks release binary locally: `gitleaks git --redact .`.

## Known issues and tech debt
- Repo lives inside OneDrive: medium. OneDrive can lock files mid-install and mid-write. Recommend moving to a non-synced path such as `C:\dev\deskos`.
- Fake claude event shapes are unverified against the real CLI: low until M2-T02.
- CI actions (`actions/checkout@v4`, `setup-node@v4`, `pnpm/action-setup@v4`, `gitleaks-action@v2`) target Node 20 and GitHub warns they are being forced onto Node 24: low. Bump to current majors when convenient. `ubuntu-latest` moves to Ubuntu 26 from 2026-10-19.
- DeskOS rewrites of hand-edited notes drop YAML comments and convert CRLF to LF: low. Fix later with the `yaml` Document API if users complain.
- `Vault.create` checks the name is free, then writes. Not race-safe across processes. Fine while the daemon is the only writer.
- `JsonlLog` assumes one writer process per log.
- Search performance at 100k notes (SPEC 10.8, p95 under 100 ms) is not measured yet: belongs to the scale suite (SPEC 10.3 item 9).
- Windows: renaming a folder while the watcher is reading a file inside fails once with EPERM. Inherent to Windows; reads are short.
- Scheduler: a handler that ignores its AbortSignal holds its slot and marker until it returns (JS cannot kill a promise): low. Handlers must honor the signal; pack authors need to know.
- Packs run in-process: module-level state in a pack is shared across workspaces. Authors must keep state inside `register`. Note for `docs/PACK_AUTHORING.md`: low.
- ApprovalGate binds the action spec, not the `fn` passed to `execute`. Each act implementation must build `fn` from `approval.action` only; cover each in the bypass hunt as they land: medium.
- Scheduler `rerun` policy has no cap: a handler that crashes the daemon every time reruns on every start: low. Add a cap if it shows up.

## Next actions (do these in order)
1. Confirm CI green for M1-T05, flip it to [x].
2. M1-T06 Connector interface, fake connector, secrets store on OS keychain (with test double). The pack host already takes `connectorCapabilities(kind)`; the connector registry should provide it and call `PackHost.reevaluate()` when connectors change. `Capability` and connector kind patterns live in `packages/core/src/capabilities.ts`.
3. When the daemon lands (M1-T07): persist the workspace's enabled pack list in workspace config and replay it through `PackHost.enable` at boot; claim the approval inbox before any pack loads.

## Open questions for the owner
- Repo is public; Section 12 default was private. Keep public? (default: keep, owner created it)
- Move the repo out of OneDrive? (default: stay put)
- Section 12 decisions: all defaults adopted, see DECISIONS.md. Change any?

## Session log (newest first)
### 2026-12-01 session 4
- Did: picked up uncommitted M1-T04 work from session 3 (not recorded in HANDOFF). Reviewed it; fixed a gap where a caller could edit a submitted request's params in memory after submit (inbox would show something other than what was hashed); fixed a flaky 10 ms sleep in a gate test. Pushed, CI green, M1-T04 done. Then M1-T05 pack host: `definePack`, `PackCatalog`, typed extension points (`panel`, `command`), `PackHost` with per-feature load/unload, namespacing, approvals facade, connector needs, register timeout, vocabulary.
- Verified by: `pnpm check` (481 tests) and `pnpm audit --audit-level high` on Windows; new suites run 15 times under coverage instrumentation without a flake. CI run 46732003561 green for M1-T04.
- Left off at: M1-T05 pushed, waiting on CI.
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
