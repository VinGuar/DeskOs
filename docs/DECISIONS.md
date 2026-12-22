# Decisions (append-only)

## 2026-10-07: Adopt SPEC Section 12 defaults
- Context: owner has not answered the Section 12 questions.
- Decision: use every default. Name DeskOS. Slack first. Best Claude model for agent jobs, a cheaper fast model for summaries, both configurable. Browser/PWA shell. Conservative per-job budget. Private repo. Voice deferred. AI off for employer workspaces until enabled. Config repo local only.
- Alternatives: block on the owner. Rejected, Section 12 says not to.
- Consequences: revisit any of these when the owner answers. Tracked in PROGRESS.md open questions.

## 2026-10-07: Node 22 is the floor, not Node 20
- Context: SPEC 4.2 says Node 20+ LTS. Node 20 reached end of life in April 2026.
- Decision: `engines.node >=22.12`, CI runs Node 22, `@types/node` pinned to 22. Owner machine runs Node 24.
- Alternatives: keep 20. Rejected, no security fixes.
- Consequences: Node 22.18+ can run erasable TypeScript directly (type stripping), which the daemon may use (decide in M1-T07).

## 2026-10-07: Biome instead of ESLint + Prettier
- Context: SPEC 4.2 allows "ESLint + Prettier (or Biome)".
- Decision: Biome 2 for lint, format, and import sorting. Config in `biome.json`, `recommended` preset.
- Alternatives: ESLint + typescript-eslint + Prettier. Rejected, 3+ deps and two configs for the same job.
- Consequences: no type-aware lint rules. `tsc` strict covers most of that ground.

## 2026-10-07: TypeScript 7, source-only internal packages, erasable syntax
- Context: TypeScript 7 (native compiler) is current. Monorepo packages need to consume each other with no build step.
- Decision: TS 7. Every internal package sets `exports` to `./src/index.ts` and imports with `.ts` extensions (`allowImportingTsExtensions`, `noEmit`). `erasableSyntaxOnly` is on so code also runs under Node type stripping. Strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`.
- Alternatives: TS 5.x with project references and a build step. Kept as fallback if TS 7 tooling breaks something.
- Consequences: no enums, namespaces, or parameter properties. A bundler or type stripping is needed when packaging (M7-T05).

## 2026-10-07: Clock interface lives in core from M0
- Context: M0-T04 needs a fake clock, which needs an interface to implement. The interface belongs in core.
- Decision: small unblocker. `packages/core/src/clock.ts` defines `Clock` and `systemClock`. `FakeClock` in testkit implements it.
- Consequences: all time-dependent core code takes a `Clock`.

## 2026-10-07: Boundary check is stricter than the spec wording
- Context: SPEC 3.1 asks for a word-boundary grep. Plain `\bgit\b` misses identifiers like `gitStatus` or `repo_path`, which are the likeliest leaks.
- Decision: `scripts/boundary.mjs` tokenizes each line, splitting identifiers on camelCase, `_`, `-`, and punctuation, then matches tokens. Also rejects common inflections (`branches`, `merged`, `deployment`, `commits`) and checks file names. `CI` is case-sensitive, all other terms are not. A line is exempt only with `boundary-allow: <reason>` (used for comments that explain the rule). Runs as `pnpm check:boundary` and as a vitest test.
- Alternatives: literal `\b` regex. Rejected, too easy to bypass by accident.
- Consequences: core cannot name things like `mergeSnapshots`. Use `combine`, `fold`, `join`.

## 2026-10-07: Repo-wide em dash check
- Context: SPEC Section 0 rule 8 bans em dashes in the repo.
- Decision: `scripts/no-em-dash.mjs`, run in CI and as a test. The character is built from its code point in the checker so no source file contains it.

## 2026-10-07: Secret scanning in two layers
- Context: M0-T06 asks for CI secret scanning and a pre-commit hook. Requiring a gitleaks binary on every dev machine (mac and Windows) is friction.
- Decision: (1) `scripts/scan-secrets.mjs`, a small dependency-free scanner, runs in the pre-commit hook on staged content and in CI on all files. (2) `gitleaks/gitleaks-action@v2` scans full history in CI. Hooks live in `.githooks/`, enabled by `core.hooksPath`, which `pnpm install` sets (`scripts/install-hooks.mjs`). No husky. Allow marker for false positives: `secret-scan-allow`. Fixtures are also checked for real hosts and emails against an allow-list in `scripts/lib/hosts.mjs` (SPEC 10.4).
- Alternatives: husky + gitleaks binary locally. Rejected, extra dependency and install burden.
- Consequences: the JS scanner is pattern-only, no entropy checks. gitleaks is the backstop. gitleaks-action needs `GITLEAKS_LICENSE` if the repo ever moves under an organization. The redaction layer (SPEC 9.6, M5) is separate and will have its own corpus; it may reuse `scripts/lib/secret-patterns.mjs` ideas but must live in core.

## 2026-10-07: Dependency audit policy
- Decision: CI runs `pnpm audit --audit-level high`. High and critical findings fail the build. Fix by upgrading, or if no fix exists, log the advisory, its reachability, and an expiry date here, then add a pnpm override or ignore.

## 2026-10-07: pnpm 9 via npm on the owner machine
- Context: `corepack enable` failed with EPERM writing to `C:\Program Files\nodejs` (no admin).
- Decision: `npm install -g pnpm@9` into the user prefix. `packageManager: pnpm@9.15.9` pins the version; CI uses `pnpm/action-setup`, which reads it.

## 2026-10-07: Fake claude event shapes are provisional
- Context: the fake binary (M0-T04) emits events shaped like `claude -p --output-format stream-json`. These shapes were written from memory, not verified.
- Decision: keep them as presets in `packages/testkit/src/fake-claude/scenario.ts`, marked UNVERIFIED. M2-T02 must check the current CLI docs, fix the presets, and record the verified flags and shapes under "Verified external facts".

## 2026-11-05: Vault file format and path rules (M1-T01)
- Context: SPEC 4.6 fixes markdown + YAML frontmatter and `<type>-<slug>-<short-id>.md`, but not parsing, ids, or path rules.
- Decision:
  - YAML via `yaml` (YAML 1.2 core schema, `uniqueKeys`). Dates and `yes`/`no` stay strings, so hand-written notes do not silently change type. Frontmatter must be a mapping. Writes are always LF; CRLF and BOM are accepted on read.
  - Entity `id` is a UUID in frontmatter. The 4-hex short id exists only to keep file names unique and is regenerated on a name clash. Renaming a file never changes the entity id.
  - Slugs keep letters and digits from any script (NFKD, accents stripped, max 60 code points), everything else becomes one dash. Empty slug is `untitled`.
  - Base frontmatter: `id`, `type`, `schema_version` (default 1), `created_at`, `updated_at`, optional `source`, `source_ref`, `links`, `raw`. Schemas are `z.looseObject` so unknown fields survive. Timestamps accept ISO datetime with offset or a bare date. A `NoteSchemaRegistry` maps type to schema; unregistered types use the base schema. Per-type schemas come in M1-T02.
  - Read results are `entity`, `plain` (no frontmatter or no `type`: a user note DeskOS did not create), or `invalid` (reported, never thrown).
  - Note paths are vault-relative and `/` separated. Backslash is a separator on every OS. Rejected: absolute, drive-relative, UNC, `.`/`..`/empty segments, any dot segment (so `.deskos`, `.obsidian`, temp files are off limits), NUL, non-`.md`. Every read/write/remove also realpaths the target and refuses anything outside the real root, plus any note that is itself a symlink. Scans skip dot entries and never follow symlinks.
  - `update` is a shallow patch; `id`, `type`, `created_at` cannot change.
- Alternatives: `js-yaml` (YAML 1.1 by default, would coerce `no` to false and dates to Date). `gray-matter` (wraps js-yaml, unmaintained). Preserving YAML comments via the `yaml` Document API: deferred, see PROGRESS tech debt.
- Consequences: a DeskOS rewrite of a hand-edited note drops YAML comments and converts CRLF to LF.

## 2026-11-05: Operational storage (M1-T01)
- Decision: `writeFileAtomic` writes `.<name>.<random>.tmp` in the target folder (with `flush`), then renames. Rename retries EPERM/EBUSY/EACCES with backoff 10..320 ms (Windows returns these while antivirus, OneDrive, or an editor holds the file). Temp files are removed on failure. `JsonStore` is one atomic JSON file per id (`^[A-Za-z0-9_-]{1,128}$`). `JsonlLog` appends with `flush`, serializes appends per instance, rotates by size to `<name>.<utc stamp>-<nnnn>.jsonl` (no colons, sorts in time order), and on first append adds a newline if a crash left a torn last line. Readers skip and report unparseable lines.
- Consequences: date-based rotation (SPEC 4.7) not done yet. One writer process per log is assumed (the daemon); cross-process locking is not provided.

## 2026-11-05: core tests depend on testkit
- Context: testkit implements core's `Clock`; core tests need `FakeClock` and `makeTempDir` (CLAUDE.md requires FakeClock in tests).
- Decision: `@deskos/testkit` is a devDependency of `@deskos/core`. pnpm warns about a workspace cycle. Harmless: packages are source-only, so there is no build order.
- Alternatives: move FakeClock into core (test code in production package), or duplicate helpers. Rejected.

## 2026-11-05: First push and CI fixes (M0)
- Remote: `https://github.com/VinGuar/DeskOs.git`, created by the owner. Its GitHub-generated initial commit (LICENSE Apache 2.0, README, Python `.gitignore` template) was merged with `--allow-unrelated-histories`, not force-pushed over. The project `.gitignore` won.
- The repo is public. Section 12 default was private; the owner created it, so it stays as is. Listed as an open question in PROGRESS.
- gitleaks `generic-api-key` flagged a fake key in `scripts/scan-secrets.test.ts` (commit 0702298): a single high-entropy fragment next to the word `api`. Fix: build fake keys from short fragments. The historical finding is listed in `.gitleaksignore` by fingerprint. Any new entry there needs a comment saying why.
- macOS: `os.tmpdir()` is under `/var`, a symlink to `/private/var`, and child processes report the resolved cwd. `makeTempDir` now returns `realpathSync.native(...)`. Tests should compare resolved paths.

## 2026-11-05: Search index is MiniSearch (M1-T01)
- Context: SPEC 4.2 allows FlexSearch or MiniSearch.
- Decision: MiniSearch 7. Zero dependencies, first-class TS types, synchronous `toJSON`/`loadJS` for the snapshot, `discard` for cheap removal with auto vacuum. Fields `title` (boost 2) and `body`; prefix search and fuzzy 0.2 on by default; terms are NFKD-folded and lowercased so accents and case do not matter. Bodies are indexed, not stored. Metadata (path, status, id, type, title, entity frontmatter, mtime, size) lives in a map beside it.
- Snapshot: `.deskos/index.snapshot`, JSON `{ format, notes, search }`, written with `writeFileAtomic`. Any parse or validation failure, or a different `format`, means a full rebuild. Bump `INDEX_SNAPSHOT_FORMAT` whenever search options or the layout change.
- Cold start: load snapshot, then reconcile: walk the vault, stat each note, re-read only on mtime or size change, drop notes no longer on disk. Stat happens before read so a mid-read edit forces a re-read next time.
- Duplicate ids (a copied file) are allowed in the index, surfaced by `duplicateIds()`, and `getById` picks the first path in sort order.
- Alternatives: FlexSearch. Faster at scale, but async multi-file export and weaker types. Revisit only if the 100k p95 budget (SPEC 10.8) fails.
- Consequences: the default tokenizer splits on spaces and punctuation, so CJK text without spaces indexes as long tokens. Fine for now.

## 2026-11-05: File watcher is node:fs.watch recursive, no chokidar (M1-T01)
- Decision: `fs.watch(root, { recursive: true })` (native on Windows and macOS, Node's inotify implementation on Linux, Node 22 floor). Events are debounced through `Clock` (100 ms). A changed `.md` path is re-read alone. Any other path (folder renamed or deleted, or unknown) reconciles that subtree. A null file name or a watcher error triggers a full reconcile. Dot paths are ignored, which also ignores our own `.deskos/` writes. A full reconcile every 5 minutes covers dropped events and Unicode normalization differences in macOS event paths.
- Alternatives: chokidar. Rejected: a dependency for what Node now does natively, and the periodic reconcile already covers the cases chokidar papers over.
- 2026-11-05 addendum: macOS FSEvents goes live shortly after `fs.watch` returns and drops events made before that (CI run 42086864296 failed this way). `start()` now reconciles once by default (`rescanOnStart`), which also covers changes between `loadIndex` and `start`. The real-fs test waits for a probe file to arrive through an event before asserting.
- Consequences: on Windows a folder cannot be renamed while any file inside is open, so a rename racing an index read can fail once with EPERM. Reads are milliseconds long. The integration test retries the rename for this reason.

## 2026-11-05: Env files for developer keys only
- Decision: developer and build-time keys go in `.env` (git-ignored, every folder). `.env.example` lists names with empty values. `scripts/env-files.test.ts` enforces both. Load with `process.loadEnvFile` or `node --env-file-if-exists`; no dotenv dependency. Keys DeskOS holds for users at runtime go in the OS keychain (SPEC 9.6), never `.env`.

## 2026-11-05: Core entities and repositories (M1-T02)
- Note types (kebab-case, in the vault): `work-item`, `thread`, `artifact`, `person`, `event`, `context-snapshot`. All loose, so packs and users can add fields. Cross-references are entity ids as strings, plus `[[wikilinks]]` in `links`. `artifact.kind` is an open string packs define. Event times keep their offset; `timezone` is an IANA name, `recurrence` an RRULE. The TS type for events is `TimelineEvent` because Node has a global `Event`.
- `derived` (model, prompt_version, source_ids with at least one id, generated_at) is an optional block in the base note shape, so any note can carry AI output and its provenance.
- Job is operational (`.deskos/jobs/<id>.json`), with Sandbox as an embedded `{ provider, path, created_at }` record, per SPEC 4.7. States: F1 list plus `interrupted`. No transition rules yet (M2-T03). Operational records share `operationalShape`: id, workspace_id, created_at, updated_at, source.
- `JobRepository` refuses a record whose `workspace_id` is not its own (isolation), and serializes updates per job id.
- `NoteRepository` registers its schema on the vault's registry (or refuses a conflicting one), updates the index on every write, and on `get` re-reads from disk; a stale index entry is healed and reported as not found.
- Default folders for new notes: Work, Threads, Artifacts, People, Events, Context. Users can move notes anywhere.

## 2026-11-05: docs/HANDOFF.md
- Context: owner asked for a handoff doc edited after every completed step, so an AI can resume easily.
- Decision: `docs/HANDOFF.md` holds only the current state: active task, what it waits on, exact next step, code map, verify commands, gotchas. Rewritten after every finished step. PROGRESS.md keeps status, history, and tech debt (updated per session). CLAUDE.md rules 1 and 3 list it first.

## 2026-11-12: Event bus and scheduler (M1-T03)
- Scope: "job scheduler" here means a generic scheduler for background work that features register (connector sync, meeting prep, standup, weekly reviews). Agent `Job` records keep their own lifecycle (M2-T03); the agent queue can use this scheduler to dispatch, but job states are not scheduler states. To avoid the name clash, scheduler records are `ScheduledTask`, run by a `TaskHandler` of a given `kind`.
- Event bus (`packages/core/src/events/`): in-process only, not persisted. Durable work goes through the scheduler or a store, never through the bus. Topics are values made by `defineTopic(name, zodSchema)`; `publish` validates the payload, deep-freezes the event, and refuses a second topic object with the same name. Names are dotted lowercase (`scheduler.run.failed`). Subscriptions take a topic, a `prefix.*` pattern, or `*`. Every event carries `workspace_id`; `bus.forWorkspace(id)` is a view that can only publish into and only sees that workspace (isolation, M1-T10). Handlers are called in subscription order; `publish` resolves after all of them settle. A throwing or rejecting handler goes to `onError` and never affects the publisher or other handlers. Unsubscribing during dispatch is safe.
- Scheduler (`packages/core/src/scheduler/`): one `Scheduler` per workspace, records at `.deskos/schedules/<id>.json` via `JsonStore`. A record from another workspace or a corrupt record is reported and skipped, never run.
  - Triggers: `once` (ISO instant), `interval` (`every_ms` >= 1000, aligned to an anchor), `daily` (`HH:MM` in an IANA timezone, optional weekdays). Daily times are computed with `Intl`, no dependency. DST: a local time that does not exist (spring forward) runs at the same offset as before the gap, so 02:30 becomes 03:30; a local time that happens twice (fall back) runs once, at the first. No cron expressions: daily plus weekdays covers every SPEC feature, and a cron library would be a dependency for nothing used yet.
  - Restart safety: before a handler runs, the record gets a `running` marker (run id, start time, attempt), written atomically. On `start()`, a record still carrying a marker is an interrupted run. The record's `on_interrupt` decides: `rerun` (run again now, same attempt counter) for idempotent handlers, `hold` (default) records `interrupted` and does not rerun. A held `once` task moves to state `interrupted` until `runNow` or `remove`; a held recurring task moves on to its next occurrence. Either way a `scheduler.run.interrupted` event fires. Guarantee: at least once for `rerun` handlers, at most once plus a visible flag for `hold` handlers. Never silently lost or silently doubled.
  - Missed runs (daemon off, laptop asleep): `misfire: "run_once"` (default) runs one catch-up run, then continues from the next slot after now; `"skip"` skips a run more than `misfire_grace_ms` late. Timers are capped at 60 s so a wall clock jump (sleep, manual change) is noticed within a minute.
  - Failures: handler errors retry with exponential backoff up to the handler's `maxAttempts` (default 1, no retry). Then `once` tasks go to `failed`, recurring tasks move on. Handler `timeoutMs` (default 10 min) aborts via `AbortSignal` and counts as a failure.
  - No overlap: one run per task at a time. `maxConcurrent` (default 4) caps runs across tasks; extra due tasks wait. A task whose handler is not registered (pack disabled) stays on disk and dormant.
  - `pause()` (kill switch) stops new runs and aborts running handlers; `stop(graceMs)` does the same for shutdown and leaves markers on handlers that outlive the grace, so the next start sees them as interrupted.
  - `upsert` with a caller-chosen id is idempotent, so features can declare their schedules on every boot without duplicates. Payloads are validated by the handler's zod schema.
- Refinements made while building it (2026-11-24):
  - The handler is called only after its marker is on disk. If pause, stop, or remove lands while the marker is being written, the handler is never called and the marker is taken back off (a handler handed an already aborted signal could wait forever).
  - A handler that ignores its `AbortSignal` keeps its slot and its marker until it returns. JS cannot kill a promise, so the record stays honest about it still running. Timeout outcome is recorded when the handler settles.
  - A `once` task with `misfire: "skip"` that is found too late goes to state `missed`. States: `active`, `completed`, `failed`, `interrupted`, `missed`.
  - An interval task with no anchor runs right away on creation (anchor defaults to `created_at`).
  - `stop(0)` is a hard stop: nothing is awaited or written after it, so any run in flight shows as interrupted on the next start.
  - Methods other than `register` throw before `start()`, so interrupted markers are always resolved before anything else touches the records.
  - `KeyedLock` (`packages/core/src/util/`) pulled out of `JobRepository` and shared with the scheduler.
- Alternatives: `croner` or `node-cron` (dependency, cron syntax not needed yet); a single shared schedule file (one corrupt write loses every schedule); persisting bus events (that is what the audit log in M1-T04 is for).

## 2026-11-24: ApprovalGate and audit log (M1-T04)
- Audit log (`packages/core/src/audit/`): `AuditLog` per workspace on `JsonlLog` at `.deskos/audit.jsonl`, `rotateDaily: true`, 10 MB segments. Entry: `id`, `at`, `workspace_id`, `actor` (`{ type: user | agent | system | feature | connector, id }`), `action` (dotted, `approval.approved`), `outcome` (`ok | denied | error | info`), optional `target`, `refs` (`inputs`/`outputs` as ids or paths, SPEC 9.3 "by reference"), and `data` (JSON). `read()` returns entries plus skipped lines; entries from another workspace count as skipped.
  - Secrets: every entry goes through a redactor before it is written. The default replaces values under secret-looking keys (`password`, `token`, `secret`, `api_key`, `authorization`, `cookie`, `private_key`, and variants) with `[redacted]`. The SPEC 9.6 pattern-based redaction layer does not exist yet; when it lands it plugs into the same `redact` option. Callers still pass references, not content, wherever they can.
- ApprovalGate (`packages/core/src/approvals/`), one per workspace:
  - `submit(input)` writes a `PendingAction` to `.deskos/approvals/<id>.json` (atomic) and audits `approval.requested`. It holds exactly what will run: `action: { type, target, params }` plus a human `title`/`summary`. `payload_hash` is sha256 of canonical JSON (sorted keys) of `{ workspace_id, type, target, params }`. `request(input)` is submit plus `awaitDecision`, matching the SPEC 4.5 sketch.
  - Deciding is a capability, not a method anyone can call: `claimInbox()` hands out the one `ApprovalInbox` (`list`, `approve`, `reject`) and throws on a second call. The daemon claims it at boot and wires it only to the authenticated UI route and the signed owner CLI (M1-T07). Features, packs, and connectors get the gate and can submit, wait, cancel, and execute, never decide. This is how "no code path may fabricate an approval" is enforced in-process.
  - An `Approval` is a frozen object the gate issued and still holds. `execute(approval, action, fn)` is the only way to run an act: it checks the approval is that exact object (a copy or a hand-made literal fails), unused, unexpired, same workspace, not paused, and that the hash of the action about to run equals the approved hash (any edit invalidates it). It then marks it used before calling `fn`, so single use holds even if `fn` throws. Every denial is audited as `act.denied` with the reason; runs are audited as `act.executed` with outcome `ok` or `error`.
  - `submit` round trips the action through canonical JSON and freezes the stored record, so the request in memory equals the one on disk and a caller editing its own object after submit cannot change what the inbox shows. Params JSON cannot represent (bigint, functions, non-finite numbers) are refused.
  - Limit: the hash binds the `ActionSpec`, not the body of `fn`. The gate cannot check that `fn` does what the spec says. The act implementations that call `execute` (connector `act`, sandbox merge) must build `fn` from the approved `approval.action` only, and the bypass hunt in later milestones covers each one.
  - Approvals live only in memory. A restart between approve and execute loses the approval and the feature must ask again: fail closed. Pending actions survive restarts (the inbox reloads them); a feature reattaches with `awaitDecision(id)`.
  - Expiry: pending actions default to 7 days, approvals to 15 minutes from approval. A sweep runs on `start()` and every 60 s on the clock, plus a check at decide and execute time. An expired pending action resolves as a `Rejection` with reason `expired`.
  - Resolution order: audit entry first (it carries the full pending record, SPEC 4.7 "moved into the audit log entry"), then delete the file. A crash in between re-shows the request on restart rather than losing the record.
  - Kill switch (SPEC 9.9): `pause()` makes every `execute` deny with reason `paused`. Requests and decisions still work so the inbox stays usable.
  - Each pending id is resolved once under a `KeyedLock`, so approve, reject, cancel, and expiry cannot race.
  - Optional bus events `approval.requested` and `approval.resolved` (with counts for the inbox badge).
- `stableJson` moved from the scheduler to `util/canonical-json.ts` with `sha256Json`, shared by both.
- Alternatives: HMAC-signed approval tokens (needs a key store, M1-T06, and protects nothing extra inside one process); persisting approvals (a file on disk would be a way to fabricate one); one gate across workspaces (breaks isolation).

## 2026-12-01: Pack host (M1-T05)
- Final pack interface (refines the SPEC 3.4 sketch). `definePack({ manifest, features })` validates and freezes. Manifest: `id` (`[a-z][a-z0-9-]*`, max 40), `version` (semver), `name`, `description`, `requires`/`optional` connector kinds, `vocabulary` (labels for core entities: `work_item`, `thread`, `artifact`, `person`, `event`, `context_snapshot`, `job`, `sandbox`, `workspace`). A `FeatureModule` is `{ id, needs, register(ctx) }`. Every connector kind a feature needs must be declared in `requires` or `optional`.
  - The other SPEC 3.4 fields (`contextProviders`, `triageSignals`, `sandboxProviders`, `modeTemplates`, `panels`, `defaultPrompts`) are not manifest arrays. A feature contributes them at register time through typed extension points: `defineExtensionPoint(name, schema)` plus `ctx.contribute(point, localId, value)`. Core defines `panel` and `command` now; each later task defines its own point (sandbox provider in M2, mode template in M3, context provider and triage signal in M5). One mechanism, one cleanup path, and nothing in the manifest that a later task has to reshape.
- `PackCatalog`: the packs this install knows, shared by all workspaces. `PackHost`: one per workspace, enables and disables catalog packs for it.
- Feature context (`ctx`) is the only handle a feature gets. Everything registered through it is tracked and undone, in reverse order, when the feature unloads: bus subscriptions, scheduler handlers, note types, contributions, and `ctx.onDispose` callbacks. `ctx.signal` aborts on unload. After unload every `ctx` call throws, so late registrations cannot leak.
  - Namespacing: task kinds become `<pack>.<kind>`, scheduled task ids `<pack>_<feature>_<id>`, contribution ids `<pack>.<id>`. A feature may publish only topics under `<pack>.` (no spoofing core topics such as `approval.resolved`); it may subscribe to anything in its workspace.
  - Approvals: the feature gets a facade, never the gate. `submit`/`request` stamp `requested_by` and `source` with the feature. `awaitDecision`, `cancel`, and `execute` only work on the feature's own requests and approvals. No inbox, no pause/resume. Audit: `ctx.audit` stamps the actor.
- Feature loading: each feature loads on its own. A feature whose connector needs are unmet is `unavailable` (not an error) and loads later through `reevaluate()` when connectors change. A feature whose `register` throws or exceeds the timeout (default 10 s on the clock) is rolled back and marked `failed`; the rest of the pack and other packs carry on. Failures are reported and audited.
- `disable(id, { by })` (user action) unloads, cancels the pack's pending approval requests, and leaves its scheduled tasks dormant on disk (the scheduler skips kinds with no handler); `purgeSchedules: true` removes them. `close()` (shutdown) unloads only, so pending requests and schedules carry over to the next boot. Enable and disable are audited as `pack.enabled`/`pack.disabled` (SPEC 9.3 config changes) and published on the bus. An enable whose audit entry cannot be written is rolled back (same rule as the gate: no trail, no change). Disable is the safe direction and is not rolled back.
- The enabled list is not persisted by the host. It belongs to workspace config (`packs: [...]`, SPEC 4.7 Config), which the daemon reads at boot and replays through `enable` in order. Order matters for vocabulary: the first enabled pack that labels an entity wins.
- Limit: packs run in-process. Module-level state in a pack object is shared by every workspace that enables it. Pack authors must keep state on `ctx` or in closures created inside `register`. Documented for `docs/PACK_AUTHORING.md` (M8-T04).
- Alternatives: static contribution arrays on the manifest (forces M1 to define every later contribution type); a pack-level `activate`/`deactivate` with manual cleanup (leaks on author error); worker isolation per pack (heavy, not needed for first-party packs, revisit with third-party packs).

## 2026-12-01: Connectors and secrets (M1-T06)
- Secrets layout. One random 256-bit key per workspace lives in the OS keychain (service `deskos`, account `workspace:<id>`). The workspace's secrets live in `.deskos/secrets.json`, each value sealed with AES-256-GCM under that key, with the workspace id and secret name as associated data (an entry copied to another name or workspace fails to open). This is the SPEC 4.2 fallback shape used as the main path. Reasons: Windows Credential Manager caps a credential at 2,560 bytes and OAuth token sets can exceed it; the file gives an enumerable list of names for "delete workspace" and "disconnect" (SPEC 9.8) without platform-specific listing; one keychain read per workspace means one macOS access prompt, not one per token. Plaintext never touches disk; the file alone is useless without the keychain.
  - A sealed file whose key is missing from the keychain is an error (`SecretsLockedError`), never silently replaced. `reset()` deletes both, after which connectors need to reconnect.
  - `SecretStore` is per workspace and has no way to name another workspace. `destroy()` removes the key and the file.
  - Values never appear in errors, logs, or audit data. Names do.
- `Keychain` interface in core (`get`/`set`/`delete` of small strings by account). Implementations: `FakeKeychain` in testkit (records calls, can be locked to simulate a denied or locked store) and `OsKeychain` in a new adapter package `packages/keychain` over `@napi-rs/keyring`. Core stays free of native code. Real-keychain tests run only with `DESKOS_TEST_OS_KEYCHAIN=1` (CI runners have no unlocked keychain on Linux and may prompt on macOS); verified locally on Windows, listed in `docs/TESTING.md`.
- Connector contract (`packages/core/src/connectors/`), refined from SPEC 4.5: `{ id, kind, provider, capabilities, health(signal), fetchSince(cursor, signal), draft?(req, signal), act?(req, signal) }`. Read results are zod-checked (`items[]` of `{ source_id, kind, occurred_at?, data }`, `next` cursor, `more`); a malformed page becomes an `error` health state, not a crash. `data` is untrusted (SPEC 9.4) and is never logged.
- `ConnectorHost`, one per workspace, is the only holder of connector objects. Features never get one. It enforces SPEC 9.1: per connector, `read` and `draft` are on unless config turns them off, `act` is off unless config enables specific action types. Every call is audited by reference (`connector.read` with counts and cursors, `connector.draft`, `connector.act` via the gate). `act` takes an `Approval` and runs only through `ApprovalGate.execute` with the action spec `{ type, target: "<connector id>:<target>", params }`; the host builds `fn` from the approved spec, never from caller input, which closes the gap noted in M1-T04.
  - `capabilities(kind)` is the union of enabled and implemented capabilities across the workspace's healthy-or-unknown connectors of that kind; `PackHost` reads it, and the host calls an `onChange` hook so the daemon can run `PackHost.reevaluate()`.
  - `remove(id, { wipeSecrets })` is "disconnect": secrets named `connector/<id>/...` are deleted.
  - Core kinds: `chat`, `email`, `calendar`, `docs`, `storage`. Any other valid kind is allowed (packs declare their own); validation is by pattern.
- Not in M1-T06: cursor persistence, backoff, rate-limit handling, token refresh (M4-T07 sync engine); OAuth flows (M4).
- Alternatives: one keychain entry per secret (size limits, no listing, many prompts); `keytar` (archived); shelling out to `security`/PowerShell/`secret-tool` (three code paths, argv leaks on macOS unless driven over stdin, slow PowerShell start); DPAPI file on Windows only (still needs the other two).

## 2026-12-01: Daemon HTTP and WebSocket (M1-T07)
- Stack: Hono on `@hono/node-server`'s `getRequestListener`, mounted on a plain `node:http` server the daemon owns, plus `ws` in `noServer` mode for `/ws`. All three have zero runtime dependencies. Owning the server means host, origin, and token checks run before routing and before any WebSocket upgrade. Fastify was the other SPEC option; it pulls 15 runtime dependencies for features we do not need.
- Binding: `127.0.0.1` only, never `0.0.0.0` or `::`. Default port 47821, `0` in tests.
- Token: 32 random bytes, base64url, created once per install and kept in the OS keychain (account `daemon:token`) through the same `Keychain` interface as secrets. Required on every `/api/*` request as `Authorization: Bearer <token>`, compared in constant time.
  - Browser UI: the daemon prints `http://127.0.0.1:<port>/#token=<token>` to an interactive terminal only. The fragment never reaches the server or logs; the page moves it to `sessionStorage` and strips it from the address bar (M1-T08). No cookies: a cookie on `127.0.0.1` is sent to every port on that host, and a bearer header cannot be attached by a cross-site page without a CORS preflight, which the daemon never answers.
  - WebSocket: browsers cannot set headers, so the token travels as a subprotocol: the client offers `deskos.v1` and `deskos.token.<token>`; the server checks the token and selects `deskos.v1`. Non-browser clients may send the bearer header instead.
- DNS rebinding and origin: every request and upgrade must have `Host` equal to `127.0.0.1:<port>` or `localhost:<port>` (else 421). An `Origin` header, when present, must be `http://127.0.0.1:<port>` or `http://localhost:<port>` (else 403). Upgrades from browsers always carry `Origin`, so a foreign page cannot open the socket. No CORS headers are ever sent; `OPTIONS` gets 405.
- Response hardening: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cache-Control: no-store` on API responses, a strict CSP on HTML. Request bodies capped at 64 KB at the `node:http` layer before anything reads them: a larger `Content-Length` gets 413 and chunked bodies get 411 (API bodies are small JSON with a known length). WebSocket messages capped at 64 KB. The Hono adapter runs with `overrideGlobalObjects: false` so the daemon never swaps the process-wide `Request`/`Response` that connectors' `fetch` uses; Hono's `bodyLimit` middleware needs those globals, which is why the cap lives in the node layer.
- The static shell at `/` needs no token (it holds no data and is how the UI gets the fragment). Everything under `/api` and `/ws` does. SPEC 9.7 "token on every request" is read as every data request.
- The approvals inbox is claimed by each workspace runtime at boot, before packs load, and is reachable only through the authenticated `POST /api/workspaces/:id/approvals/:pid/approve|reject` routes, deciding as `{ type: "user", id: "owner" }`. The signed owner CLI (SPEC 9.2) uses the same routes with the bearer token.
- `WorkspaceRuntime` composes one workspace's core parts (audit log, gate, scheduler, pack host, connector host, secret store) with workspace-scoped wiring. `Daemon` owns the runtimes and the server. Kill switch: `POST /api/automation/pause` pauses every gate and scheduler (SPEC 9.9).
- WebSocket protocol: the client sends `{ type: "subscribe", workspace_id, topics }`; the server forwards matching bus events from that workspace only, as `{ type: "event", event }`. Unknown workspaces and malformed messages get an error frame; repeated bad frames close the socket.
- User config dir (`DESKOS_HOME`, else `%APPDATA%\DeskOS`, `~/Library/Application Support/DeskOS`, or `$XDG_CONFIG_HOME/deskos`) is resolved in the daemon entry point for now and moves behind the OsAdapter in M1-T09.
- Alternatives: cookies plus CSRF tokens (port-shared cookies, more moving parts); token in the query string (ends up in logs and history); Fastify (dependency weight); `@hono/node-ws` (hides the upgrade, harder to reject before handshake).

## 2026-12-01: Web UI shell (M1-T08)
- Stack: React 19 and Vite 8 (SPEC 4.2). No `@vitejs/plugin-react`: Vite 8 transforms TSX with Oxc and the automatic React runtime by default, so the only cost of leaving it out is no fast refresh in dev. Add it if dev reloads get annoying. Plain CSS with custom properties, no CSS framework.
- Split: `packages/ui-core` holds everything generic and testable: the daemon client (zod-checked responses), token handling, the event stream client, the command palette model, the panel registry, and the shell components. `apps/web` is only the Vite entry and build. The boundary check covers ui-core.
- Token in the browser: on load the shell reads `#token=` from the fragment, keeps it in `sessionStorage`, and strips it from the address bar with `history.replaceState`. No token means a "open the link from the daemon" screen, never a prompt to paste secrets into forms.
- CSP stays strict (`script-src 'self'`, `style-src 'self'`): no inline scripts or style attributes. Components use class names only. The daemon serves the built `apps/web/dist` at `/` when it exists (static files from that folder only, path-checked, no directory listing) and the placeholder page otherwise.
- Panels: the shell renders `panel` contributions (M1-T05) for the current workspace from a component registry keyed by the contribution's `component`. An unknown key renders an "unavailable" card, never a crash. The daemon gains `GET /api/workspaces/:id/panels`.
- Live updates: the shell subscribes over the WebSocket to `approval.*`, `pack.*`, and `automation.*` for the selected workspace and refetches what changed. Reconnects with capped backoff.
- Tests: logic in ui-core with vitest (pure functions plus server-side rendering with `react-dom/server`, no DOM library). Browser flows with Playwright (`pnpm test:e2e`, Chromium) against a real daemon started by a test harness with a fake keychain and seeded workspaces. CI runs e2e on ubuntu only (SPEC 10.7).
- Alternatives: Preact (smaller, but React is the SPEC default and the panel ecosystem expects it); jsdom or happy-dom for component tests (more dependencies, and Playwright covers real behavior); Tailwind (build step and class soup for a small UI).

## 2026-12-01: OsAdapter interface and os-fake (M1-T09)
- `OsAdapter` lives in core (`packages/core/src/os/`), with no platform calls in core. Surface: `platform`, `capabilities()`, `configDir()`, `registerHotkey(combo, cb)`, `openMode(mode)`, `focusWindow(ref)`, `listMonitors()`, `onMonitorsChanged(cb)`, `notify(n)`. Refines SPEC 4.5 with SPEC 4.4's `focusWindow` and runtime monitor changes.
- Every operation returns an `OsResult` (`{ ok: true, value }` or `{ ok: false, reason: "unsupported" | "failed", message }`) instead of throwing, so "not supported on this OS" is a value the UI can show (F2 AC3, SPEC 10.3 graceful degradation). `capabilities()` says up front what will be unsupported.
- `ResolvedMode` is the layout resolver's output (M3-T01): an ordered list of placements, each with a monitor id, an optional virtual desktop index (the single-monitor path), a rectangle, and what to open (`app`, `url`, `folder`, `terminal`, or a DeskOS view). The adapter does not interpret zones; the resolver does. M3 may split `openMode` into finer adapter steps if the contract suite needs them; that change gets its own entry.
- Hotkey combos are parsed and normalized in core (`parseHotkey`: modifiers in a fixed order, `Ctrl`/`Alt`/`Shift`/`Meta`, one key), so "Ctrl+Alt+1" and "alt+ctrl+1" are the same binding everywhere.
- `FakeOsAdapter` (`packages/adapters/os-fake`): records every call in order (F2 AC1), scriptable monitors and monitor changes, `press(combo)` fires hotkey callbacks, capabilities can be switched off to exercise the unsupported path, and failures can be injected. It is also what unsupported platforms get.
- Install-level paths moved out of the daemon: `packages/adapters/os-system` provides `createSystemOsAdapter()`, which knows the per-OS config dir today and reports everything else unsupported until the M3 adapters land. Its tests run the pure path logic for all three platforms on every OS.

## 2026-12-01: Coverage floors and mutation testing (SPEC 10.2)
- Coverage floors are enforced by vitest thresholds: 85% lines, branches, functions, and statements for `packages/core/src/**` and `apps/daemon/src/**`. CI runs `pnpm test:coverage` on ubuntu (once is enough; macOS and Windows run plain `pnpm test`). Entry points (`apps/daemon/src/main.ts`, `apps/web/src/main.tsx`, the fake claude `bin.mjs`) are excluded: they only wire tested parts together.
- Mutation testing with Stryker (`pnpm test:mutation`, `stryker.config.json`) on the safety-critical modules that exist so far: `ApprovalGate`, `ConnectorHost` (the act path), and the daemon's `security.ts`. A focused `vitest.stryker.config.ts` runs only their suites. Run on demand and before closing a milestone, not on every push (minutes per run). Threshold in `docs/TESTING.md`; sandbox and workspace isolation and redaction join the list as they land.
- pnpm keeps plugins out of Stryker's reach, so `stryker.config.json` names the vitest runner by path.
- Stryker's sandbox loads a second copy of `@deskos/core` through `node_modules`, which exposed that `ConnectorHost` recognized `ConnectorFailure` with `instanceof`. It now uses `ConnectorFailure.is()`, a `Symbol.for` brand that works across copies (a connector package that bundles its own core would have hit the same bug).
- `@stryker-mutator/core` brings six moderate advisories (`qs` via its dashboard client, `minimatch`). Dev-only, never fed untrusted input; accepted under the audit policy (high and critical fail). Revisit when Stryker updates them.

## 2026-12-01: Sandbox providers and pack-swe skeleton (M2-T01)
- Core contract (`packages/core/src/sandbox/`): `SandboxProvider` with `create(spec, signal)`, `diff(sandbox, opts)`, `destroy(sandbox)`. Packs contribute providers through a `sandbox-provider` extension point. Core also ships a `scratch` provider (an empty folder per job; SPEC 3.2 "general: scratch dir"), so jobs work in workspaces with no domain pack.
- The caller (the job runner, M2-T03) decides placement and scope, not the provider: `SandboxSpec` carries `root` (where to create it, `<workspace>/.deskos/sandboxes/`) and `allowedRoots` (the workspace folder plus paths approved through the gate, SPEC 3.3). A provider must refuse a target outside `allowedRoots`. Providers never see workspace internals beyond `root`.
- A sandbox record gains an optional `meta` map (additive schema change) for provider details. `SandboxDiff` lists changed files (status, rename source, line counts) plus a patch capped by `maxPatchBytes` with a `truncated` flag.
- `runProcess` in core: spawn with an argument array (never a shell), capture stdout and stderr with a byte cap, timeout and abort signal, kills the child on either. Used by providers now and by the agent and test runners later.
- `pack-swe` worktree provider: target is an absolute repository path inside `allowedRoots` (checked on the real path, after symlinks). Creates a new branch `deskos/<short id>` off the repository's current HEAD commit, in a worktree at `<root>/<short id>`, with `core.longpaths=true` so deep trees work on Windows. Records `repo`, `branch`, and `base` (commit id) in `meta`. Diff stages everything in the worktree (its own index) and compares with `base`, renames detected. Destroy removes the worktree (forced) and deletes the branch, only if it carries the `deskos/` prefix, and is safe to repeat. This is DeskOS cleaning up its own sandbox (F1 AC5), not an agent operation (SPEC 9.5).
- Extension points whose values are objects with methods (providers) validate with `z.custom` and keep the object itself. `z.object` would copy the methods off a class instance and lose `this` (private fields then throw). A test calls a provider through the registry.
- Line endings in worktrees follow the user's own git config (`core.autocrlf`), so a checkout looks like their normal one. Tests compare normalized text.
- Vocabulary: work item = Ticket, artifact = Change, thread = Discussion, sandbox = Worktree, job = Agent run.
- Alternatives: libgit2 bindings (native dependency, and the CLI is what users debug with); worktrees next to the repository (spreads DeskOS state outside the workspace and makes "delete workspace" incomplete, SPEC 9.8); diffing against the working tree without staging (misses untracked files).

## 2026-12-01: AgentRunner for Claude Code headless (M2-T02)
- Core `agents/` module: `AgentRunner.run(request, signal)` returns an `AsyncIterable<AgentEvent>`. `ClaudeCodeRunner` is the first implementation; others can be swapped in (SPEC 4.2). Events are normalized and small: `started`, `text`, `tool_use`, `tool_result`, `denied`, `stderr`, `raw` (unknown message types, kept for the log), `malformed` (non-JSON or wrong shape, raw text preserved, F1 AC6), and exactly one terminal `finished` with outcome, subtype, session id, cost, tokens, turns, exit code, and the result text or errors.
- Invocation (verified flags, see "Verified external facts"): `claude -p --output-format stream-json --verbose --permission-mode acceptEdits --strict-mcp-config` plus `--model`, `--max-turns`, `--max-budget-usd` (from the job budget), `--allowedTools` and `--disallowedTools` from the request, `--append-system-prompt` with the sandbox rules, and `-r <session id>` to continue a session (request changes, F1). Never `bypassPermissions` or `--dangerously-skip-permissions`.
  - Why `acceptEdits`: the most restrictive documented mode that still lets the agent edit files in its sandbox (SPEC 9.5). In `-p` runs anything else that would need approval is denied. Shell commands are allowed only by explicit `--allowedTools` rules (for example `Bash(npm test *)`), which packs supply. Web tools (`WebFetch`, `WebSearch`) are disallowed by default: network is off unless a job opts in.
  - `--strict-mcp-config` with no `--mcp-config`: no MCP servers from user or project config reach an agent.
- The prompt goes on stdin, not argv: no command-line length limit (Windows caps it near 32k), and it does not show in process listings. The docs show stdin with `-p` but not stdin as the only prompt; the owner checks this on the real CLI (manual checklist) before M2 exit.
- Working directory is the sandbox path. `--add-dir` only for folders the job declared and the gate approved (SPEC 9.5); none by default.
- Environment is built from an allowlist (`PATH`, home and temp folders, locale, the platform's required variables, and `ANTHROPIC_*` / `CLAUDE_*` for authentication) instead of inheriting everything, so DeskOS's own variables and unrelated secrets never reach an agent (SPEC 9.6). The request can add variables.
- Streaming: stdout is read line by line; a single line over 1 MB is cut and reported as malformed so a runaway line cannot exhaust memory. Wall-time limits and cancellation abort through the signal and kill the process; the `finished` event then says `cancelled` or `timed_out`.
- Budget enforcement as a job state (pause and ask for approval, F1 AC3) belongs to the job manager in M2-T03; the runner reports cost and passes `--max-budget-usd` as a hard backstop.

## 2026-12-01: Job state machine, limits, and recovery (M2-T03)
- Transitions are a pure table (`packages/core/src/jobs/job-states.ts`); anything else throws `IllegalTransitionError`. `queued -> starting | cancelled`; `starting -> running | needs_input | failed | cancelled | interrupted`; `running -> needs_input | review | failed | cancelled | interrupted`; `needs_input -> queued | review | cancelled`; `review -> approved | rejected | queued | cancelled`; `interrupted -> queued | cancelled`. `approved`, `rejected`, `failed`, `cancelled` are final. Going back to `queued` is how a job continues: resume after a restart, continue past a limit, or request changes (the next run resumes the same agent session). `starting -> needs_input` is the limit check before a run (below).
- `JobManager`, one per workspace (`WorkspaceRuntime.jobQueue`), owns the queue: concurrency limit (default 3, F1), sandbox creation through the provider the job names (`core.scratch` built in, pack providers by contribution id such as `swe.git-worktree`; placed under `<workspace>/.deskos/sandboxes/`, scope = workspace folder), the agent run, and the job log. Every agent event goes to `.deskos/job-logs/<id>.jsonl` (append-only), including malformed lines and a `runner_error` line if the runner itself throws, so raw output survives failures (F1 AC6). Audited: every transition (`job.transition`), agent start and stop, the files changed after a run (`sandbox.changes`), and sandbox removal (SPEC 9.3).
- Nothing leaves a job stuck in `starting` or `running`: if anything throws mid-run (runner, audit, store), the job moves to `failed` (or `interrupted` / `cancelled` if we were stopping it). A queue pass that started before a job was queued runs again, so no job waits for an unrelated event to start. A record the queue cannot read (corrupt, another workspace's) is reported once and skipped; it does not stop the queue.
- Limits (F1 AC3). Any overrun moves the job to `needs_input` and submits an approval request (`job.continue`, target `job:<id>`, params: which limit, used, allowed). The job never continues on its own.
  - Cost is a total over all runs: each run gets `--max-budget-usd` = the job's limit minus what it has spent (at least 0.01, the CLI takes two decimals). Before a run (request changes, continue), a spent budget asks first instead of starting the agent.
  - Tokens: the CLI reports usage only when a run ends, so `max_tokens` is checked before each run against the running total. Cost is the mid-run guard.
  - Wall time is per run (the runner's timeout). Turns come from the CLI (`max_turns` outcome); the job has no turn budget.
  - Files changed is checked after a run, from the sandbox diff. It cannot run mid-run: the worktree diff stages into the index (`git add -A`) and would collide with the agent's own git use. If the diff fails and a file limit is set, the job asks (used unknown) rather than passing silently.
  - Approving raises the limit that was hit: double it, and for totals leave at least the original allowance on top of what is used. Then it re-queues to resume the session ("Continue where you left off."), except a file limit: the agent had finished, so approving moves it to review. Rejecting or expiry moves the job to review with the work so far.
  - An approval granted while the gate's kill switch is on is denied (`paused`, not burned) and held in memory; lifting the kill switch uses it (also when it was lifted while the denial was in flight: CI on Windows caught that race). If it expired meanwhile, the job moves to review with the reason. A request decided before a restart (the approval object died with the process) moves the job to review. A job parked but stopped before its request was submitted asks again on the next start.
- Restart (F1 AC2): on `start()`, jobs left in `starting` or `running` become `interrupted`, logs untouched. `resume(id)` re-queues with the saved session; `discard(id)` cancels and destroys the sandbox. Tested by killing a real child process mid-job (`crash-child.fixture.ts`, run with Node type stripping), by on-disk crash states, and by stopping and restarting the daemon.
- Orphaned agents: if the daemon is killed, the agent process is not (Windows does not kill children with their parent). It exits when it next writes to its closed stdout or reaches its own end. We do not kill by stored pid on restart: a reused pid could name an unrelated process. Tech debt in PROGRESS.md.
- Kill switch: `pause()` stops starting jobs and aborts running agents; they become `interrupted` so nothing is lost. Lifting it does not restart them; the owner resumes each job. A runtime opened paused starts its queue paused.
- `cancel(id)` kills a running agent, withdraws a pending continue request from the inbox, and destroys the sandbox; if the run ended on its own just before the abort, the job is still cancelled. `reject(id)` (from review) destroys the sandbox. The approve path (merge or PR) is M2-T06. A sandbox whose provider is no longer loaded is reported, not dropped silently.
- Storage (`storage/atomic.ts` `PathGate`): on Windows, renaming over a file fails while any handle to it is open, so a UI polling a record made the write that changed it fail after the retry budget (seen in tests: EPERM after about 3 s, job marked failed). This process's reads (`JsonStore.get`, `Vault.read`, through `readFileGuarded`) and its atomic renames now exclude each other per path: readers share, a rename waits for them and holds new readers back so steady reads cannot starve it. Other processes (antivirus, sync clients, editors) are still covered only by the rename retries (raised to about 3 s).
- `@deskos/pack-swe` is a dev dependency of `apps/daemon` so the daemon F1 suite runs real worktrees. Internal package, no new external code.

## 2026-12-22: Queue and review API (M2-T04)
- Routes in `apps/daemon/src/job-routes.ts` under `/api/workspaces/:ws/`: `sandbox-providers`, `jobs` (list newest first, create), `jobs/:id`, `jobs/:id/log?limit=`, `jobs/:id/diff`, and `POST jobs/:id/{cancel,resume,discard,reject,request-changes}`. Every action is the owner's (`OWNER` in the audit). Approve (merge or PR) is not a route here: it goes through the approval gate in M2-T06.
- Input is strict zod with caps (title 200, instructions 20 000, wall limit 24 h, cost 1000); unknown fields and unknown providers are 400. Job ids must match the record id pattern before any lookup. Errors: unknown or foreign job 404 `unknown_job`, wrong state 409 `illegal_transition` (with from and to), diff while the agent runs 409 `job_running`.
- `JobManager.diff(id)` runs under the job's lock and refuses while its agent runs, so a provider that needs the sandbox to itself (the worktree diff stages the index) never races an agent. Review patches are capped at 1 MB and come back marked truncated.
- The scratch provider's patch is now a unified diff (`--- /dev/null`, `+++ b/<path>`, one hunk), so the review screen renders every provider the same way, and it counts lines like a diff does (a trailing line break is not another line).

## Spec deviations
- 2026-12-01: secrets are sealed in a per-workspace file with the key in the keychain, rather than each secret in the keychain (SPEC 9.6 wording; SPEC 4.2 allows it as the fallback). See "Connectors and secrets (M1-T06)".
- 2026-11-05: added `docs/HANDOFF.md` beyond the SPEC 11.1 file list (see above).
- 2026-10-07: Node floor 22, not 20 (see above).
- 2026-10-07: Boundary check stricter than "word-boundary grep" (see above).
- 2026-10-07: SPEC has two sections numbered 4.7 (Operational storage, Config). Docs refer to Config as "4.7 Config" to avoid ambiguity. No behavior change.

## Dependencies (name, why, alternatives considered)
- `typescript` (dev): SPEC language. Alternative: none.
- `vitest` (dev): SPEC test runner. Alternative: node:test, weaker watch/coverage/TS story.
- `@vitest/coverage-v8` (dev): coverage floors in SPEC 10.2. Alternative: istanbul provider, slower.
- `@biomejs/biome` (dev): lint + format in one tool. Alternative: ESLint + Prettier.
- `@types/node` (dev, pinned ^22): Node API types matching the engine floor.
- `zod` (testkit, core): SPEC-mandated validation at every boundary. Used in testkit for scenario and fixture schemas, in core for frontmatter and operational records.
- `minisearch` (core, ^7.2.0): in-memory full-text index with snapshot support. Pure JS, zero dependencies. Alternative: flexsearch (see 2026-11-05 index entry).
- `yaml` (core, ^2.9.1): frontmatter parse/serialize. Pure JS, zero dependencies, YAML 1.2. Alternatives: js-yaml, gray-matter (see 2026-11-05 vault entry).

- `@napi-rs/keyring` (keychain package, ^2.1.2): OS keychain access (macOS Keychain, Windows Credential Manager, Linux Secret Service) via prebuilt napi binaries, no install scripts, no runtime dependencies, MIT. Alternatives: `keytar` (archived), shelling out to OS tools (see M1-T06 entry).

- `hono` (daemon, ^4.13.23), `@hono/node-server` (daemon, ^2.1.11), `ws` (daemon, ^8.23.1), `@types/ws` (daemon dev): daemon HTTP and WebSocket. All MIT, zero runtime dependencies. Alternatives: Fastify and `@fastify/websocket` (see M1-T07 entry).

- `react`, `react-dom` (ui-core and web, ^19.3.1), `@types/react`, `@types/react-dom` (dev): SPEC 4.2 UI stack. `vite` (web dev, ^8.4.5, the copy vitest already uses; bumped from 8.3.3 on 2026-12-22 for GHSA-p4f5-76q4-ffq7, a critical dev server issue fixed in 8.3.7): UI build. `@playwright/test` (web dev, ^1.65.2): SPEC 10.1 e2e tier. Alternatives: see M1-T08 entry.

- `@stryker-mutator/core`, `@stryker-mutator/vitest-runner` (root dev, ^10.1.1): SPEC 10.2 mutation testing. Supports vitest >= 2. Alternatives: none maintained for vitest.

## Verified external facts (what, source, date verified)
- Claude Code CLI, headless (verified 2026-12-01 from https://code.claude.com/docs/en/headless, https://code.claude.com/docs/en/cli-reference, and https://code.claude.com/docs/en/agent-sdk/typescript; the CLI reference and some SDK types were read partly through a summary, marked *):
  - Print mode `-p` / `--print`, prompt as argument or piped stdin (10 MB cap). `--output-format text|json|stream-json`; every stream-json example adds `--verbose`. `--input-format text|stream-json`.
  - Stream messages by `type`: `system` (subtype `init` first, with `session_id`, `cwd`, `tools`, `model`, `permissionMode`, `mcp_servers`; also subtypes `api_retry`, `permission_denied`), `assistant` and `user` (`message` is an Anthropic API message, `parent_tool_use_id` null for the main conversation), `stream_event` (with `--include-partial-messages`), hook events, `result`. Find the result by `type`; a message can follow it.
  - Result*: `type: "result"`, `subtype` `success` or `error_max_turns` | `error_during_execution` | `error_max_budget_usd` | `error_max_structured_output_retries`; `is_error`, `session_id`, `num_turns`, `duration_ms`, `duration_api_ms`, `total_cost_usd` (an estimate), `usage` (snake_case token counts, main loop only), `modelUsage`, `permission_denials` (`tool_name`, `tool_use_id`, `tool_input`). Success has `result: string`; errors have `errors: string[]`.
  - `--model`, `--max-turns N`, `--max-budget-usd <amount>` (client-side estimate, can overshoot), `-r` / `--resume <session id>`, `--session-id <uuid>`*, `--add-dir`, `--append-system-prompt`, `--system-prompt`*. Working directory is the process cwd; no `--cwd` flag.
  - Permissions: `--permission-mode default|acceptEdits|plan|auto|dontAsk|bypassPermissions|manual`; `-p` runs start in manual mode (calls needing approval are denied) from v2.1.302. `--allowedTools` / `--disallowedTools` take rule strings such as `Bash(npm test *)` (the space before `*` matters). `--strict-mcp-config`* with `--mcp-config`. `--permission-prompts none` denies anything that would prompt (v2.1.259+).
  - Exit 0 on success, non-zero on failure; invalid flags go to stderr before the run; failures inside the run are reported as the result on stdout; SIGTERM exits 143.
- react 19.3.1, vite 8.4.0 (8.3.3 pinned to share vitest's copy), `@playwright/test` 1.65.2, `@vitejs/plugin-react` 6.3.0 (not used). Vite 8 transforms JSX with Oxc and the automatic runtime by default (`runtime` default `'automatic'` in rolldown's transform options). Source: npm registry metadata and the installed type definitions, 2026-12-01.
- `hono` 4.13.23 (2026-11-26), `@hono/node-server` 2.1.11 (2026-11-20, Node >= 20, exports `getRequestListener(fetch)`, `serve`, `createAdaptorServer`), `ws` 8.23.1 (2026-11-27). Source: npm registry metadata and `@hono/node-server`'s `dist/index.d.mts` on unpkg, 2026-12-01.
- `@napi-rs/keyring` 2.1.2 is latest (published 2026-10-19), MIT, optional platform packages for darwin x64/arm64, win32 x64/ia32/arm64, linux gnu/musl x64/arm64 and more. API: `AsyncEntry(service, username)` with `getPassword()` (null when absent), `setPassword()`, `deleteCredential()` (false when absent). Source: npm registry metadata and the package's `index.d.ts` on unpkg, 2026-12-01.
- Resolved versions on 2026-10-07 (npm registry via pnpm install): typescript 7.0.2, vitest 5.0.3, @biomejs/biome 2.5.15, zod 4.6.5, pnpm 9.15.9. Source: install output.
- `pnpm audit` works against the registry with pnpm 9.15.9. Source: local run, 2026-10-07.
- Biome 2.5 deprecates `linter.rules.recommended` in favor of `preset`. Source: `biome check` output, migrated with `biome migrate`, 2026-10-07.
- `yaml` 2.9.1 is current on npm with no dependencies. Source: `pnpm view yaml`, 2026-11-05.
- zod <4.6.6 has GHSA-mrhx-c7xc-m3w5 (high, memory exhaustion on oversized constrained collections). Upgraded core and testkit to zod ^4.6.7. `pnpm audit --audit-level high` clean after. Source: local audit, 2026-11-05.
- Node 20 end of life April 2026. Source: Node.js release schedule (from memory, not re-fetched this session).
