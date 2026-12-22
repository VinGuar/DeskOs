# Runbook

## Prerequisites
- Node 22.12 or newer (`node --version`).
- pnpm 9: `npm install -g pnpm@9` (or `corepack enable pnpm` if you have write access to the Node install dir).
- git.

## Setup
```
pnpm install
```
This also sets `core.hooksPath` to `.githooks`, which turns on the pre-commit secret scan.

## Keys and env vars
- Developer and build-time keys go in `.env` at the repo root: copy `.env.example` to `.env` and fill it in. Every `.env` and `.env.*` file, in any folder, is git-ignored. `scripts/env-files.test.ts` fails if that ever changes or a real env file is committed.
- New variable: add the name (no value) to `.env.example` with a comment saying what uses it.
- Load in Node with `process.loadEnvFile()` or `node --env-file-if-exists=.env`. No dotenv dependency.
- Keys DeskOS stores for a user at runtime (connector tokens) are not env vars. They go in the OS keychain (SPEC 9.6, M1-T06).

## Daily commands
- `pnpm check`: everything CI runs, except gitleaks and the audit.
- `pnpm format`: apply Biome formatting and safe fixes.

## Pre-commit hook
- Blocks commits whose staged content looks like it contains a secret. Prints the file, line, and rule, never the value.
- False positive: add a comment containing `secret-scan-allow` with a reason on that line.
- If the hook is not running: `git config core.hooksPath` should print `.githooks`. Re-run `pnpm install`.

## Reset local state
- Each workspace keeps operational state in `<workspace>/.deskos/`: `audit.jsonl` (and rotated segments), `approvals/`, `schedules/`, `chats/` (Ask conversations, safe to delete), `secrets.json`, the index snapshot. The index snapshot is safe to delete. Deleting `approvals/` drops pending requests. Deleting `secrets.json` disconnects every connector in that workspace.
- The keychain holds one key per workspace (service `deskos`, account `workspace:<id>`) and the daemon token (account `daemon:token`). If a workspace key is lost, its `secrets.json` cannot be opened: delete that file and reconnect the connectors.
- Install-level files live in the user config dir (`DESKOS_HOME` overrides): `config.json` (workspaces) and `daemon.json` (pid and port of the running daemon, no token).

## Running the app
- Config: create `config.json` in the user config dir (`%APPDATA%\DeskOS` on Windows, `~/Library/Application Support/DeskOS` on macOS, `$XDG_CONFIG_HOME/deskos` or `~/.config/deskos` on Linux, or set `DESKOS_HOME`):
  ```json
  { "workspaces": [{ "id": "side-1", "name": "My project", "type": "side-project", "path": "/absolute/path/to/folder", "packs": [] }] }
  ```
- Post-run tests (optional, per workspace): add `"jobs": { "test_command": ["pnpm", "test"], "test_timeout_ms": 600000 }` to a workspace. It runs in each job's sandbox after a successful agent run; the result shows on the review screen. It is a program and its arguments, never a shell line: no `&&`, pipes, or redirects. On Windows, `.cmd` and `.bat` programs (`pnpm`, `npm`) work, but their arguments cannot contain `" % ! ^ & | < >`; put anything complex in a script file and run that. A job can name its own command from the new job form, or none. The command runs the code the agent wrote, with a reduced environment (no Claude credentials) but no OS-level sandbox: only use it in workspaces whose agents you would let run tests anyway.
- AI switch (per workspace): `"ai": { "enabled": true, "chat_model": "haiku", "chat_timeout_ms": 120000 }`. Unset `enabled` means off for `employer` workspaces and on for the rest. With AI off, Ask sends nothing to a model and says so, and agent jobs cannot be created, resumed, or sent back for changes; an employer workspace needs `"enabled": true` before it runs agents. Ask runs the `claude` CLI with no tools, so it uses your existing Claude login. Conversations are files in `<workspace>/.deskos/chats/`; deleting one there or in the UI removes it.
- Approving a job: Approve on the review screen puts a request in Approvals; nothing moves until you approve it there. For a git worktree job it then fast-forwards the branch the job started from (merging that branch into the job's first if it moved). It never forces. If your checkout has uncommitted edits in the same files, or the changes conflict, the job stays in review with the reason; your files are untouched. DeskOS runs no git hooks for its own steps; run your checks before pushing.
- Start: `pnpm --filter @deskos/daemon start` (optionally `-- --port 0` for a free port). Listens on `127.0.0.1:47821` by default.
- In an interactive terminal it prints `Open: http://127.0.0.1:<port>/#token=...`. Use that link; the token never goes to logs. The web UI arrives in M1-T08; for now `/` is a placeholder page.
- API: every `/api/*` call needs `Authorization: Bearer <token>`. Example: `curl -H "Authorization: Bearer <token>" http://127.0.0.1:47821/api/workspaces`.
- Dev and smoke runs: set `DESKOS_KEYCHAIN_SERVICE=deskos-dev` (or any name) and `DESKOS_HOME` to a scratch folder so the run never touches the real keychain entries or config.
- Kill switch: `POST /api/automation/pause` (and `/resume`).

## Troubleshooting
- `EPERM` during `pnpm install` on Windows inside OneDrive: OneDrive may be locking files in `node_modules`. Pause sync or move the repo outside OneDrive (recommended, see PROGRESS.md).
- Line endings: `.gitattributes` forces LF on checkout on every OS. If a file shows as fully changed on Windows, run `git add --renormalize .`.
