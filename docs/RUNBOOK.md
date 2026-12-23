# Runbook

## Prerequisites
- Node 22.12 or newer (`node --version`).
- pnpm 9: `npm install -g pnpm@9` (or `corepack enable pnpm` if you have write access to the Node install dir).
- git.
- macOS, for modes: Apple's Command Line Tools (`xcode-select --install`; git usually brought them already).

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
- Each workspace keeps operational state in `<workspace>/.deskos/`: `audit.jsonl` (and rotated segments), `approvals/`, `schedules/`, `chats/` (Ask conversations, safe to delete), `secrets.json`, `connectors/` (what a calendar feed or file handed over last), the index snapshot. Deleting `connectors/` makes those calendars hand over everything again. The index snapshot is safe to delete. Deleting `approvals/` drops pending requests. Deleting `secrets.json` disconnects every connector in that workspace.
- The keychain holds one key per workspace (service `deskos`, account `workspace:<id>`) and the daemon token (account `daemon:token`). If a workspace key is lost, its `secrets.json` cannot be opened: delete that file and reconnect the connectors.
- Install-level files live in the user config dir (`DESKOS_HOME` overrides): `config.json` (workspaces) and `daemon.json` (pid and port of the running daemon, no token).

## Running the app
- Config: create `config.json` in the user config dir (`%APPDATA%\DeskOS` on Windows, `~/Library/Application Support/DeskOS` on macOS, `$XDG_CONFIG_HOME/deskos` or `~/.config/deskos` on Linux, or set `DESKOS_HOME`):
  ```json
  { "workspaces": [{ "id": "side-1", "name": "My project", "type": "side-project", "path": "/absolute/path/to/folder", "packs": [] }] }
  ```
- Post-run tests (optional, per workspace): add `"jobs": { "test_command": ["pnpm", "test"], "test_timeout_ms": 600000 }` to a workspace. It runs in each job's sandbox after a successful agent run; the result shows on the review screen. It is a program and its arguments, never a shell line: no `&&`, pipes, or redirects. On Windows, `.cmd` and `.bat` programs (`pnpm`, `npm`) work, but their arguments cannot contain `" % ! ^ & | < >`; put anything complex in a script file and run that. A job can name its own command through the API (`test_command` on `POST /api/workspaces/<id>/jobs`), or none. The command runs the code the agent wrote, with a reduced environment (no Claude credentials) but no OS-level sandbox: only use it in workspaces whose agents you would let run tests anyway.
- AI switch (per workspace): `"ai": { "enabled": true, "chat_model": "haiku", "chat_timeout_ms": 120000 }`. Unset `enabled` means off for `employer` workspaces and on for the rest. With AI off, Ask sends nothing to a model and says so, and agent jobs cannot be created, resumed, or sent back for changes; an employer workspace needs `"enabled": true` before it runs agents. Ask runs the `claude` CLI with no tools, so it uses your existing Claude login. Conversations are files in `<workspace>/.deskos/chats/`; deleting one there or in the UI removes it.
- Approving a job: Approve on the review screen puts a request in Approvals; nothing moves until you approve it there. For a git worktree job it then fast-forwards the branch the job started from (merging that branch into the job's first if it moved). It never forces. If your checkout has uncommitted edits in the same files, or the changes conflict, the job stays in review with the reason; your files are untouched. DeskOS runs no git hooks for its own steps; run your checks before pushing.
- Connectors (per workspace, optional): `"connectors": [{ "id": "gh", "kind": "vcs", "provider": "github", "capabilities": ["read"], "repositories": ["owner/name"] }]`. GitHub takes 1 to 20 repositories each and only reads, unless you turn comments on ("GitHub comments" below). Google: see "Google Calendar", "Gmail", and "Google Docs" below. Markdown and text files on this machine: "Documents from a folder". Exported mail: "Mail from exported files". Any other calendar, or Google without a client id: "Calendar address or file". Outlook: see "Outlook mail and calendar" below. Slack: see "Slack" below. Anything else that has an MCP server: "MCP servers" below. Restart DeskOS after a config change. A mistake in one entry turns off that connector only; the reason is in the terminal output and in `GET /api/workspaces/<id>/connectors`. Never put a token in the config.
- GitHub comments (off by default): put `"capabilities": ["read", "draft", "act"], "act_types": ["comment"]` in the GitHub entry, give the token "Issues: Read and write" (or "Pull requests: Read and write") for those repositories, and restart DeskOS. Each comment still waits in Approvals and is posted only after you approve it. Nothing in the app drafts one yet (M4-T09). Not tried on the real GitHub.
- Connector tokens: with DeskOS running, `pnpm --filter @deskos/daemon connect -- <workspace id> <connector id>` asks for the token (not shown), stores it sealed, and prints the connector's status. `--remove` at the end deletes it. Set the same `DESKOS_HOME` and `DESKOS_KEYCHAIN_SERVICE` as the running daemon, if you use them. For GitHub: a fine-grained token for just those repositories, read-only: Metadata, Contents, Pull requests, Issues, Actions, Commit statuses, Deployments. Nothing syncs on a schedule yet (M4-T07).
- Google Calendar: reads your main calendar and the others ticked in Google Calendar (at most 10), from 30 days back to 180 ahead. Nothing syncs on a schedule yet (M4-T07), so events do not show up in the app so far. Google needs a client id of your own, made once at https://console.cloud.google.com:
  1. Make a project (any name, for example DeskOS).
  2. APIs & Services, Library: find "Google Calendar API" and turn it on.
  3. Google Auth platform, Branding: app name DeskOS, your email twice, create.
  4. Audience: External, then add your own Google address under Test users. (If it offers a personal mode for only your account, take that: its sign-ins should not end after 7 days.)
  5. Clients, Create client, type Desktop app, create. Copy the client id and the client secret: Google shows the secret only this once. Keep it in your password manager if you also want Gmail, which asks for it again.
  6. Add to the workspace's `connectors`: `{ "id": "gcal", "kind": "calendar", "provider": "google", "client_id": "<the client id>", "capabilities": ["read"] }`. The secret does not go here. Restart DeskOS.
  7. `pnpm --filter @deskos/daemon connect -- <workspace id> gcal`: paste the secret when asked, open the printed page, and allow both permissions. Google warns that the app is not verified; it is your own, so continue. It ends with "Connector status: ok".
- While the Google project is in Testing, a sign-in ends after 7 days: run the same command again (it keeps the secret). `--remove` signs out and forgets the secret too; it also ends the permission at Google, unless another connector uses the same project.
- Gmail: reads the last 30 days of mail once, then what changes; never sends or changes anything. Attachments are not fetched, only their names. Nothing syncs on a schedule yet (M4-T07), so mail does not show up in the app so far. It uses the Google project and client id from "Google Calendar" (do its steps 1 to 5 first if you have none), but it is a connector of its own with its own sign-in:
  1. APIs & Services, Library: find "Gmail API" and turn it on.
  2. Add to the workspace's `connectors`: `{ "id": "gmail", "kind": "email", "provider": "google", "client_id": "<the client id>", "capabilities": ["read"] }`. Restart DeskOS.
  3. `pnpm --filter @deskos/daemon connect -- <workspace id> gmail`: paste the client secret when asked (lost it: add a new one to the client in the console), open the printed page, and allow reading your mail (the `gmail.readonly` permission). It ends with "Connector status: ok".
- Google Docs: reads the text of Google Docs and Slides, yours and those shared with you: the ones edited in the last 90 days once, then what changes; never changes anything. Not read: Sheets, PDFs, Office files, other files, and shared drives. Nothing syncs on a schedule yet (M4-T07), so documents do not show up in the app so far. It uses the Google project and client id from "Google Calendar" (do its steps 1 to 5 first if you have none), with its own sign-in:
  1. APIs & Services, Library: find "Google Drive API" and turn it on.
  2. Add to the workspace's `connectors`: `{ "id": "gdocs", "kind": "docs", "provider": "google", "client_id": "<the client id>", "capabilities": ["read"] }`. Restart DeskOS.
  3. `pnpm --filter @deskos/daemon connect -- <workspace id> gdocs`: paste the client secret when asked, open the printed page, and allow seeing your Drive files (the `drive.readonly` permission: Google has no narrower one that covers all your documents). It ends with "Connector status: ok".
- For Gmail and Google Docs, the 7 day limit and `--remove` work as for the calendar. Removing one Google connector leaves the others signed in.
- Outlook mail and calendar: two connectors, each with its own sign-in. Mail: the inbox, sent items, and archive, the last 30 days once, then what changes; not mail a rule files straight into a folder of your own; names of attached files only. Calendar: your main calendar, from 30 days back to 180 ahead. They can only read. Nothing syncs on a schedule yet (M4-T07), so nothing of it shows up in the app so far. Microsoft needs a client id of your own, made once. (Steps from Microsoft's documentation, not tried yet: names may differ a little.)
  1. Open https://entra.microsoft.com and go to App registrations, New registration. Name: DeskOS. Accounts: "Any Entra ID Tenant + Personal Microsoft accounts". Register, then copy the "Application (client) ID". A personal account may first have to get a directory of its own; a work account may not be allowed to register apps.
  2. In the app: Authentication, Add Redirect URI, "Mobile and desktop applications", custom address `http://localhost` (no port), save. Do not make a client secret: Microsoft refuses one from a desktop app, and DeskOS does not ask for it.
  3. Add one or both to the workspace's `connectors`, then restart DeskOS:
     `{ "id": "outlook", "kind": "email", "provider": "microsoft", "client_id": "<the client id>", "capabilities": ["read"] }`
     `{ "id": "ocal", "kind": "calendar", "provider": "microsoft", "client_id": "<the client id>", "capabilities": ["read"] }`
  4. `pnpm --filter @deskos/daemon connect -- <workspace id> outlook` (then the same with `ocal`): open the printed page, pick the account, and allow it. It ends with "Connector status: ok".
  - An app registered for one organization only, or for personal accounts only, also needs `"tenant"` in the entry: the organization's id or domain, or `"consumers"`.
  - A sign-in ends after about 90 days without use, or when the password changes: run the same command again.
  - `--remove` deletes the sign-in here. Microsoft offers no way to end it from DeskOS, so remove DeskOS there too: personal account at https://account.live.com/consent/Manage, work or school account at https://myapps.microsoft.com (the three dots on the app, "Manage your application"). If it is not listed there, deleting the app registration ends it as well.
  - The organization does not allow it: use "Calendar address or file", "Mail from exported files", or "Pasted email and chat" below.
- Calendar address or file: reads any calendar that can be published as iCalendar (`.ics`), from 30 days back to 180 ahead. No client id needed. Nothing syncs on a schedule yet (M4-T07), so events do not show up in the app so far.
  1. Get the calendar's secret address. Whoever has it can read the calendar, so treat it like a password. Menu names may differ a little:
     - Google Calendar on the web: Settings, pick the calendar on the left, Integrate calendar, "Secret address in iCal format". Not the public address, which only works for public calendars. A work account may not show it.
     - Outlook on the web: Settings, Calendar, Shared calendars, Publish a calendar, pick the calendar and "Can view all details", Publish, copy the ICS link.
     - iCloud: share the calendar as a Public Calendar and copy the `webcal://` link.
  2. Add to the workspace's `connectors`: `{ "id": "cal", "kind": "calendar", "provider": "ics", "capabilities": ["read"] }`. The address does not go here; an entry with one is refused. One connector per calendar. Restart DeskOS.
  3. `pnpm --filter @deskos/daemon connect -- <workspace id> cal`: paste the address when asked (not shown). It ends with "Connector status: ok". `--remove` deletes it. If the address leaks, reset it at the calendar service and connect again.
  - The address must be `https://` or `webcal://` and on the internet: a calendar server on this machine or the home network is refused. The service decides how fresh the feed is; some take hours to show a change.
  - A file instead: add `"file": "<full path of the .ics file>"` to the entry (in JSON on Windows, `/` or `\\` between folders). There is nothing to paste; `connect` just prints the status.
- Documents from a folder: reads the Markdown and plain text files (`.md`, `.markdown`, `.txt`) in a folder and the folders in it; never changes anything. No account needed. Nothing syncs on a schedule yet (M4-T07), so documents do not show up in the app so far.
  1. Add to the workspace's `connectors`: `{ "id": "papers", "kind": "docs", "provider": "folder", "folder": "<full path of the folder>", "capabilities": ["read"] }` (in JSON on Windows, `/` or `\\` between folders). Restart DeskOS.
  2. `pnpm --filter @deskos/daemon connect -- <workspace id> papers` prints the status; there is nothing to paste.
  - Not read: Word, PDF, and other files, names that start with a dot, `node_modules`, and links to other places. At most 5000 documents, so pick the folder with your documents, not your whole home folder. Files that OneDrive keeps only online are downloaded when they are read.
- Mail from exported files: reads saved messages (`.eml`) and mailbox exports (`.mbox`) in a folder and the folders in it; never changes anything. No account needed. Nothing syncs on a schedule yet (M4-T07), so mail does not show up in the app so far.
  1. Make a folder and put the files in it. Gmail: export Mail at https://takeout.google.com and unpack the download; leave the labels Spam and Trash out of the export. Apple Mail: Mailbox, Export Mailbox. Most other programs save a message as `.eml`. Thunderbird keeps mailboxes in files without an ending (`Inbox`): put a copy in the folder and name it `Inbox.mbox`. (Menu names not checked.)
  2. Add to the workspace's `connectors`: `{ "id": "old-mail", "kind": "email", "provider": "mail-files", "folder": "<full path of the folder>", "capabilities": ["read"] }` (in JSON on Windows, `/` or `\\` between folders). Restart DeskOS.
  3. `pnpm --filter @deskos/daemon connect -- <workspace id> old-mail` prints the status; there is nothing to paste.
  - Not read: Outlook's `.msg` and `.pst`, zip files, what attachments contain (only their names and sizes), and mail marked as spam or deleted (Gmail labels in English only). Taking a file out of the folder does not delete the messages that were read from it.
- Slack: reads your direct messages, group messages, and the channels you select, with their threads: the last 30 days once, then what is new. It cannot write. Nothing syncs on a schedule yet (M4-T07), so messages do not show up in the app so far. Mentions are found only in what it reads: one in a channel you did not select is missed. It needs a small Slack app of your own, made in the workspace you want to read; a workspace may ask an admin to approve it. (Steps from Slack's documentation, not tried yet: names may differ a little.)
  1. Open https://api.slack.com/apps?new_app=1, choose to make the app from a manifest, pick your workspace, and paste this as JSON:
     `{"display_information":{"name":"DeskOS"},"oauth_config":{"scopes":{"user":["channels:read","groups:read","im:read","mpim:read","channels:history","groups:history","im:history","mpim:history","users:read"]}}}`
     Check the summary (user permissions to read, no bot) and press Create.
  2. In the app's settings open "OAuth & Permissions", press "Install to Workspace", and allow it. Back on that page, copy the user token under "OAuth Tokens". It starts with `xoxp-`. Treat it like a password: it reads everything these permissions cover, not only the channels you select.
  3. Add to the workspace's `connectors`: `{ "id": "slack", "kind": "chat", "provider": "slack", "channels": ["#general", "#my-team"], "capabilities": ["read"] }`. Channels by name or id, at most 50, only ones you are in. Without `channels` it reads direct and group messages only. The token does not go here. Restart DeskOS.
  4. `pnpm --filter @deskos/daemon connect -- <workspace id> slack`: paste the token when asked (not shown). It ends with "Connector status: ok". Otherwise it says what is wrong: a permission the app lacks (add it to the app, then install it again), or a selected channel that is not among yours.
  - A renamed channel has to be renamed in the config too; an id avoids that. `--remove` deletes the token here; to end it at Slack as well, remove the app from the workspace.
  - Slack does not allow it: use "Pasted email and chat" below.
- MCP servers: reads what a local MCP server offers (its resources) and the results of tools you pick, as documents. Local programs only, no remote servers. Nothing syncs on a schedule yet (M4-T07), so documents do not show up in the app so far. The server is somebody's program and runs with your user account's rights: use only ones you trust. (Not tried with a real one yet.)
  1. Add to the workspace's `connectors`: `{ "id": "wiki", "kind": "docs", "provider": "mcp", "command": "npx", "args": ["-y", "<package>@<version>"], "env": ["<NAME>"], "tools": [{ "tool": "<tool>", "args": {}, "title": "My open issues" }], "capabilities": ["read"] }`. The server's own instructions give the command, arguments, and variables. `env` has names only, never values; leave it out if the server needs none. Without `tools` only resources are read. Restart DeskOS.
     List only tools that read: DeskOS calls each one at every sync, without asking you.
  2. `pnpm --filter @deskos/daemon connect -- <workspace id> wiki`: paste each value when asked (not shown). It ends with "Connector status: ok". Run it again to change one value: Enter keeps a stored one. `--remove` deletes them all.
  - The first start with `npx` downloads the server and can take longer than the minute a check gets ("took longer than 60000 ms"). It goes on in the background: run `connect` again a little later.
  - To try it without an account: `"args": ["-y", "@modelcontextprotocol/server-everything"]`, the protocol's own test server, no `env`.
  - On Windows, arguments for `npx` cannot contain `" % ! ^ & | < >`. Relative paths count from your home folder: give full ones.
- Pasted email and chat: keeps what you paste, for services that cannot be connected. Nothing shows pastes in answers yet (M4-T07).
  1. Add to the workspace's `connectors`: `{ "id": "chat-notes", "kind": "chat", "provider": "paste", "capabilities": ["read"] }`, or with `"kind": "email"`. Restart DeskOS.
  2. Open Pastes in the sidebar (or Ctrl+K, "Paste email or chat"), paste, and press Save paste. The rest is optional. The list below the form deletes a paste, its text too.
  - The same through the API: `POST /api/workspaces/<workspace id>/connectors/chat-notes/pastes` with `{ "text": "..." }`. Optional: `from`, `at` (like `2026-12-23T10:00:00-05:00`), `channel` (chat), `subject` (email; `from` is an address there). `GET` lists them, `DELETE .../pastes/<paste id>` deletes one, its text too.
  - An email pasted with its headers ("Show original" in Gmail) needs no other fields. At most 64 KB at once; save larger mail as `.eml` and use the folder above.
- Start: `pnpm --filter @deskos/daemon start` (optionally `-- --port 0` for a free port). Listens on `127.0.0.1:47821` by default.
- In an interactive terminal it prints `Open: http://127.0.0.1:<port>/#token=...`. Open that link in a browser: it is the web UI. The token never goes to logs.
- API: every `/api/*` call needs `Authorization: Bearer <token>`. Example: `curl -H "Authorization: Bearer <token>" http://127.0.0.1:47821/api/workspaces`.
- Dev and smoke runs: set `DESKOS_KEYCHAIN_SERVICE=deskos-dev` (or any name) and `DESKOS_HOME` to a scratch folder so the run never touches the real keychain entries or config.
- Kill switch: `POST /api/automation/pause` (and `/resume`).
- Default place for jobs started from Home: `"jobs": { "default_provider": "<provider id>", "default_target": "<path>" }`. Unset: the first pack sandbox provider when the workspace folder holds `.git` (target: the workspace folder), else a scratch folder.

## Using the app
- The sidebar holds everything: the workspace switcher, New chat, the views (Home, Jobs, Approvals, Modes, Pastes where it is set up, Audit log; a count shows what needs you), your past chats, and at the bottom Ask, Commands, Pause automation, the connection status, and the theme.
- Home is the assistant. Ask a question, ask for something written, or ask how to do something. Answers cite their sources; click a citation number to open it. Your jobs are listed on the right (on a wide enough window).
- To hand work to an agent, turn on "Agent" in the message box before sending. The reply is one job card, already written. Start runs it; Edit changes it first; Dismiss drops it. With Agent off it is only conversation. The switch turns itself off after each message.
- Agents work in a sandbox copy. They can read, search, and change files, but they cannot run commands or reach the network. If the workspace has `jobs.test_command`, DeskOS runs it after the agent stops and shows the result.
- A job's page has a status card on top that says what is happening and what you can do now, then three tabs: Conversation (what the agent did, and a box to message it), Changes (the files it changed), Details (summary, tests, settings, the full event log).
- Talk to a running job on its own page, not on Home. A message sent while it works reaches the agent when its current run ends. In review, a message asks for changes and the agent continues in the same session.
- Approve on a job page asks in Approvals first; nothing lands until you approve it there. Reject and Stop delete the job's work, and ask once more before they do.
- Modes set up your desk for a task in one step: each opens apps, folders, web pages, terminals, or DeskOS views, each on a screen and in a position (left half, right third, and so on). Give one a hotkey to switch from any app, or run `Mode: <name>` from Ctrl+K. Save current layout makes a mode from the windows open now, for you to check and name. Modes written in config.json (`modes` in a workspace, SPEC 4.7) are read only in the app; Copy makes one you can edit. Running a mode again moves its windows back instead of opening more. On Windows it all works (M3-T03): apps by their Start menu name (`Notepad`, `Visual Studio Code`) or the full path to the `.exe`, web pages in a new window of your default browser, folders in File Explorer, terminals in Windows Terminal. Paths must be full (`C:\...` or `~\...`). Not yet on Windows: virtual desktops (a mode with more screens than you have puts the extra screens' windows on the ones you have, and says so) and DeskOS views. On macOS (M3-T02, not yet checked on a real Mac): apps by their name in Applications (`Visual Studio Code`, `Safari`), a bundle id, or the full path to the `.app`; web pages in a new window of your default browser (Safari decides between a tab and a window itself); folders in Finder; terminals in Terminal. Paths must be full (`/Users/...` or `~/...`). The first time, DeskOS builds a small helper with Apple's Command Line Tools, and macOS asks you to give the app DeskOS runs in (Terminal, for example) Accessibility access, which moving windows needs. Not on macOS: Spaces and DeskOS views. On Linux (M3-T04, checked only on a bare X server in CI so far): X11 sessions only. Apps by their name in the applications menu (`Visual Studio Code`, `Files`), a command (`code`), or a full path; web pages and folders in your default browser and file manager (mimeapps.list, else `xdg-open`); terminals from `$TERMINAL`, `x-terminal-emulator`, your desktop's own, or a known one. Paths must be full (`/home/...` or `~/...`). It needs python3 (3.6 or newer) and libX11, which desktop installs have; notifications need `notify-send` (libnotify). Virtual desktops work where the window manager has them. On Wayland, hotkeys, placing, focus, and window lists say "not supported on Wayland" (Wayland lets no app move other apps' windows); log in to an X11 session ("GNOME on Xorg" and the like) to use modes. Not on Linux: DeskOS views.
- Ctrl+J (Cmd+J) opens the Ask panel over any view; Escape closes it. Ctrl+K (Cmd+K) opens the command palette.

## Troubleshooting
- Windows, modes do nothing and say PowerShell is locked: DeskOS drives windows through Windows PowerShell 5.1 (part of Windows). Some work PCs run it in Constrained Language mode or block the C# compiler it uses; then every desk action answers "failed" with that reason. Nothing to fix in DeskOS; ask IT, or use modes on another machine.
- Windows, a mode's hotkey says "already used by Windows or another app": Windows keeps many Win-key combos, and apps register their own. Pick another combo in the mode's editor.
- Windows, a window will not move: Windows does not let a normal app move windows of apps running as administrator. Run that app normally, or leave it out of the mode.
- macOS, modes say DeskOS needs Apple's Command Line Tools: run `xcode-select --install` in Terminal, then open the mode again. DeskOS builds its helper once (a few seconds) into `desk-helper` in the config dir; deleting that folder makes it build again.
- macOS, windows open but do not move: give Accessibility access to the app DeskOS runs in (System Settings, Privacy & Security, Accessibility). macOS asks once; if you said no, turn it on there. If it is on and still fails, turn it off and on again (macOS can keep an old entry after the app updates).
- macOS, a hotkey says macOS does not allow it: macOS 15 refuses hotkeys whose only modifiers are Option and Shift. Add Ctrl or Cmd.
- macOS, a window in full screen does not move: full-screen windows live in their own Space. Leave full screen, then open the mode again.
- Linux, modes say "not supported on Wayland": pick an X11 session at the login screen ("GNOME on Xorg", "Plasma (X11)"), then start DeskOS from it.
- Linux, modes say DeskOS needs python3 or cannot load libX11: install `python3` and `libx11-6` (Debian, Ubuntu) or `libX11` (Fedora) with your package manager.
- Linux, a hotkey says another program uses it: X11 gives a combo to the first program that asks. Pick another combo, or free it in your desktop's keyboard settings.
- `EPERM` during `pnpm install` on Windows inside OneDrive: OneDrive may be locking files in `node_modules`. Pause sync or move the repo outside OneDrive (recommended, see PROGRESS.md).
- Line endings: `.gitattributes` forces LF on checkout on every OS. If a file shows as fully changed on Windows, run `git add --renormalize .`.
