# Progress (last updated: 2026-12-01 by Claude Code session 4)

## Status
- Current milestone: M1 Core engine. M0, M1-T01 to M1-T05 complete (last fully green CI run 46734962336). M1-T06 to M1-T11 code complete, green locally, pushed as `1f9e6bd`; waiting for a CI run where macOS gets a runner (GitHub macOS capacity problems today).
- CI: `.github/workflows/ci.yml` on `https://github.com/VinGuar/DeskOs` (public). Runs on push to main and on PRs.
- Test summary: vitest 625 passed and 2 opt-in skipped locally (481 confirmed on all three OSes at M1-T05); Playwright e2e 7/7 locally. Lint, typecheck, boundary, em dash, secret scan, gitleaks, audit clean. Coverage measured ad hoc with `pnpm test:coverage`, not gated in CI yet: approval-gate 98.5% statements / 96.3% branches, audit-log 100% / 95.7%, pack-host about 96% / 90%, connector host 97.5% / 94%, secret store 96.6% / 93.8%.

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

- `definePack`/`PackCatalog`, extension points, `PackHost` (load, unload, rollback, timeout, connector needs, namespacing, approvals facade, vocabulary, two-workspace isolation): `packages/core/src/packs/*.test.ts`.

- `SecretStore` (AES-256-GCM sealed file, key in keychain, AAD binding, lost key fails closed, tamper detection, workspace separation): `packages/core/src/secrets/secret-store.test.ts`. `OsKeychain` against the real Windows Credential Manager (opt-in): `packages/adapters/keychain/src/os-keychain.test.ts`.
- `ConnectorHost` (tiers, act off by default and per type, act rebuilt from the approval through the gate, bypass hunt, kill switch, health mapping, timeouts, malformed responses, disconnect wipes secrets) with `FakeConnector`: `packages/core/src/connectors/connector-host.test.ts`.
- Daemon (127.0.0.1 only, token in keychain, bearer auth, Host and Origin checks, no CORS, body caps, hardening headers, static UI serving with traversal tests, approvals, audit, panels, kill switch, WebSocket auth and per-workspace event streams): `apps/daemon/src/*.test.ts`. Real-process smoke run on Windows: shell 200, API without token 401, foreign Host 421.
- Web UI shell (workspace switcher, dashboard panels, approvals inbox, audit log, command palette, theme, kill switch, live updates): `packages/ui-core/src/**/*.test.ts(x)` and Playwright `apps/web/e2e/shell.spec.ts`.
- `OsAdapter`, `parseHotkey`, `FakeOsAdapter`, `SystemOsAdapter` (config dir per OS): `packages/core/src/os/`, `packages/adapters/os-*`.
- Workspace isolation across every layer and a zero-connector workspace: `apps/daemon/src/isolation.test.ts`. `pack-hello` through the full stack and the pack toggle suite: `apps/daemon/src/pack-hello.test.ts`.

## In progress
- Waiting on CI for `1f9e6bd` (M1-T06 to M1-T11). See `docs/HANDOFF.md`.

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
- Enabling packs from the UI and editing workspaces are not exposed yet: packs come from `config.json`, changes need a daemon restart: low until M7 onboarding.
- `VaultWatcher` is not started by the daemon yet, so notes edited outside DeskOS show up in search only after a restart: low until capture and recall (M5/M7).
- No axe accessibility scan in e2e yet (SPEC 10.5 item 9): planned for M7-T04, the accessibility pass.
- Pack features cannot address a specific connector yet (only kinds); `pack-hello` assumes a connector named `chat`. Revisit with real connectors in M4.
- Scheduler `rerun` policy has no cap: a handler that crashes the daemon every time reruns on every start: low. Add a cap if it shows up.

## Next actions (do these in order)
1. Confirm CI green on all jobs (including macOS and the new e2e job) for `1f9e6bd` or a later commit; flip M1-T06 to M1-T11 to [x] with the run id.
2. M1 exit check: empty dashboard, workspace switching, approvals inbox, audit log (Playwright covers each), isolation and boundary tests green. Then mark M1 complete in TASKS.md.
3. Before M2: add mutation testing (Stryker) for ApprovalGate and the connector act path and record thresholds in TESTING.md (SPEC 10.2); gate coverage floors in CI.
4. M2-T01 `pack-swe` skeleton.

## Open questions for the owner
- Repo is public; Section 12 default was private. Keep public? (default: keep, owner created it)
- Move the repo out of OneDrive? (default: stay put)
- Section 12 decisions: all defaults adopted, see DECISIONS.md. Change any?

## Session log (newest first)
### 2026-12-01 session 4 (continued)
- Did: M1-T06 (`SecretStore`, `Keychain`, `@deskos/keychain` over `@napi-rs/keyring`, connector contract, `ConnectorHost`, `FakeKeychain`, `FakeConnector`), M1-T07 (daemon: Hono plus `ws` on node:http, token, host and origin checks, API, WebSocket, `WorkspaceRuntime`, kill switch), M1-T08 (ui-core and `apps/web`, Vite 8, React 19, Playwright e2e and CI job), M1-T09 (`OsAdapter`, `os-fake`, `os-system`), M1-T10 (isolation suite, zero-connector workspace; runtime now owns vault, index, jobs), M1-T11 (`pack-hello`, pack toggle suite).
- Found and fixed: Biome turning `
` in template literals into raw line breaks (broke raw HTTP refusals); Hono `bodyLimit` needing global Request override (moved the cap to the node layer and kept globals untouched); a gitleaks false positive on the RFC 6455 sample nonce; an interval-trigger test racing the creation-time run.
- Verified by: `pnpm check` (625 tests), `pnpm audit --audit-level high`, Playwright 7/7 four times, local gitleaks (release binary, checksum verified), real-keychain tests and a real-process daemon smoke run on Windows. CI: M1-T06/T07 code green on all three OSes across runs 46736742665 and 46739641436 (macOS cancelled by GitHub once, gitleaks false positive once).
- Left off at: waiting for CI on `1f9e6bd`.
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
