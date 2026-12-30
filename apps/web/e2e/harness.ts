/**
 * Starts a real daemon for the Playwright suite: fake keychain, two seeded
 * workspaces, a throwaway pack with panels, the real agent runner on the
 * fake claude binary (it writes one file and succeeds), and the built UI. Also starts a
 * tiny control server so tests can create approval requests while the page
 * is open. Ask (F13) answers come from a scripted fake chat model. The desk
 * is a fake OS adapter with two screens and three open windows, so modes
 * (F2) open, capture, and answer hotkeys without touching the real desk.
 * GitHub is scripted, with pull requests turned on in one workspace.
 * Test-only; never shipped.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import {
  ClaudeCodeRunner,
  contextProviderPoint,
  type DeliveryScope,
  definePack,
  PackCatalog,
  panelPoint,
  ScratchSandboxProvider,
  sandboxProviderPoint,
} from "@deskos/core";
import { builtInConnectors, Daemon, OWNER, TOKEN_ACCOUNT } from "@deskos/daemon";
import { FakeOsAdapter } from "@deskos/os-fake";
import {
  FakeChatModel,
  FakeKeychain,
  fakeClaudeScenarios,
  prepareFakeClaude,
} from "@deskos/testkit";

const port = Number(process.env.DESKOS_E2E_PORT);
const token = process.env.DESKOS_E2E_TOKEN;
if (!Number.isInteger(port) || !token) throw new Error("set DESKOS_E2E_PORT and DESKOS_E2E_TOKEN");

const root = mkdtempSync(path.join(os.tmpdir(), "deskos-e2e-"));
const configDir = path.join(root, "config");
mkdirSync(configDir, { recursive: true });

/** An MCP server with one page. */
const wikiServer = path.join(root, "wiki-server.mjs");
writeFileSync(
  wikiServer,
  `
import { createInterface } from "node:readline";
const results = {
  initialize: { protocolVersion: "2025-11-25", capabilities: { resources: {} } },
  "resources/list": { resources: [{ uri: "wiki:compost", name: "Compost" }] },
  "resources/read": { contents: [{ uri: "wiki:compost", text: "Turn it weekly." }] },
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = results[method];
  const answer = result ? { result } : { error: { code: -32601, message: "no" } };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
});
`,
);

writeFileSync(
  path.join(configDir, "config.json"),
  JSON.stringify({
    workspaces: [
      {
        id: "work",
        name: "Day job",
        type: "employer",
        path: path.join(root, "work"),
        packs: ["garden"],
        // Facts about work items follow a change within a second or so (F3).
        context: { update_within_seconds: 20 },
        // Places to paste (M4-T02): one of each kind. The other workspace has none.
        connectors: [
          { id: "team-chat", kind: "chat", provider: "paste", capabilities: ["read"] },
          { id: "old-mail", kind: "email", provider: "paste", capabilities: ["read"] },
          // Nobody gave it a token (M4-T07).
          {
            id: "work-gh",
            kind: "vcs",
            provider: "github",
            repositories: ["acme/office"],
            capabilities: ["read"],
          },
        ],
        // A mode from config (F2): listed read only, its hotkey bound at start.
        modes: [
          {
            id: "garden-desk",
            name: "Garden desk",
            hotkey: "Ctrl+Alt+G",
            layout: [
              { monitor: 1, zone: "left", open: [{ app: "Planner" }] },
              { monitor: 2, zone: "full", open: [{ url: "https://example.com/garden" }] },
            ],
          },
        ],
      },
      {
        id: "home",
        name: "Home projects",
        type: "personal",
        path: path.join(root, "home"),
        packs: ["shed"],
        connectors: [
          // Pull requests on (M4-T06), on the scripted GitHub below.
          {
            id: "gh",
            kind: "vcs",
            provider: "github",
            repositories: ["acme/garden"],
            capabilities: ["read", "draft", "act"],
            act_types: ["pull_request.open"],
          },
        ],
        // Post-run tests (M2-T05): checks the file the fake agent writes.
        jobs: {
          test_command: [
            process.execPath,
            "-e",
            "const t = require('fs').readFileSync('harvest.md', 'utf8'); console.log('checked ' + t.trim().split(String.fromCharCode(10)).length + ' lines'); process.exit(t.includes('Tomatoes') ? 0 : 1);",
          ],
        },
      },
      {
        id: "club",
        name: "Garden club",
        type: "side-project",
        path: path.join(root, "club"),
        connectors: [
          // Signs in through the browser, on the scripted Google below.
          {
            id: "club-cal",
            kind: "calendar",
            provider: "google",
            client_id: "1234-club.apps.googleusercontent.com",
            capabilities: ["read"],
          },
          // Runs a small server that needs a value.
          {
            id: "club-wiki",
            kind: "docs",
            provider: "mcp",
            command: process.execPath,
            args: [wikiServer],
            env: ["WIKI_KEY"],
            capabilities: ["read"],
          },
        ],
      },
      {
        // What waits on the owner (F4), pasted below, and a pull request that
        // can be answered. No other spec uses it.
        id: "desk",
        name: "Front desk",
        type: "side-project",
        path: path.join(root, "desk"),
        connectors: [
          { id: "notes", kind: "chat", provider: "paste", capabilities: ["read"] },
          {
            id: "yard-gh",
            kind: "vcs",
            provider: "github",
            repositories: ["acme/yard"],
            capabilities: ["read", "draft", "act"],
            act_types: ["comment"],
          },
        ],
      },
    ],
  }),
);

// A note for Ask to find and cite. Written before start: the daemon indexes it on open.
mkdirSync(path.join(root, "home"), { recursive: true });
writeFileSync(
  path.join(root, "home", "Budget.md"),
  "# Budget plan\n\nThe budget is due Friday. Sam has the numbers.\n",
);

/** A note the owner wrote. */
function writeNote(workspace: string, name: string, lines: string[]): void {
  const file = path.join(root, workspace, name);
  mkdirSync(path.dirname(file), { recursive: true });
  const at = "2026-01-01T09:00:00Z";
  const fields = [`created_at: ${at}`, `updated_at: ${at}`, ...lines];
  writeFileSync(file, `---\n${fields.join("\n")}\n---\n`);
}

// Work items for the briefs (F3): one the garden pack knows about, one that is done.
writeNote("work", "Work/Pond.md", [
  "id: pond",
  "type: work-item",
  "title: Repair the pond",
  "status: in_progress",
  "due: 2026-03-04",
]);
writeNote("work", "Work/Fence.md", [
  "id: fence",
  "type: work-item",
  "title: Paint the fence",
  "status: done",
]);

// Two in a workspace where AI is on, each with something to summarize.
writeNote("home", "Work/Gate.md", [
  "id: gate",
  "type: work-item",
  "title: Oil the gate",
  "status: open",
]);
writeNote("home", "Threads/Oil.md", [
  "id: oil",
  "type: thread",
  "title: Which oil for hinges",
  "work_item: gate",
]);
writeNote("home", "Work/Seeds.md", [
  "id: seeds",
  "type: work-item",
  "title: Sort the seeds",
  "status: open",
]);
writeNote("home", "Threads/Seeds.md", [
  "id: seed-swap",
  "type: thread",
  "title: Seed swap in spring",
  "work_item: seeds",
]);

// An approved reply that an earlier run could not send.
const unsentDir = path.join(root, "work", ".deskos", "unsent");
mkdirSync(unsentDir, { recursive: true });
writeFileSync(
  path.join(unsentDir, "late-reply.json"),
  JSON.stringify({
    id: "late-reply",
    workspace_id: "work",
    created_at: "2026-01-01T09:00:00Z",
    updated_at: "2026-01-01T09:00:00Z",
    source: "chat",
    title: "Reply about the compost",
    summary: "Saturday works.",
    action: { type: "message.reply", target: "club:compost" },
    state: "sending",
  }),
);

/** Ask's model: cites what it was sent, suggests things, or stalls when asked to. */
const chatModel = new FakeChatModel((req) => {
  const question = req.messages.at(-1)?.content ?? "";
  const ref = req.data?.find((d) => d.relevance === "match")?.ref;
  // A work item's summary: S1 is the item itself, S2 its conversation. The
  // price is in no fact, so that sentence must not be shown (F3 AC3).
  if (req.system.includes("the summary of one work item")) {
    if (JSON.stringify(req.data).includes("Sort the seeds")) return { deltas: [], end: "hang" };
    return "You asked which oil to use [S2].\nThe gate is still open [S1].\nIt costs 900 [S2].";
  }
  // What a triage item asks (F4): S1 is the message.
  if (req.system.includes("answer what waits on them")) {
    if (JSON.stringify(req.data).includes("no hurry")) return { deltas: [], end: "hang" };
    return "ASK: Somebody asks about the shed [S1].\nREPLY:\nHello, [your answer].";
  }
  // Agent on: one job card, filled in from the request.
  if (req.system.includes("they want this request done by an agent")) {
    return {
      deltas: [
        "An agent will count the harvest and write it down.\n",
        `::: proposal job\ntitle: Count the harvest\n---\nWrite the counts to harvest.md. ${question}\n:::\n`,
      ],
    };
  }
  // What a connector brought in (M4-T09): the scripted GitHub's issue.
  if (ref && /lettuce/i.test(question)) return `The slugs issue is still open [${ref}].`;
  if (/take your time/i.test(question)) {
    return { deltas: ["Thinking ", "it over"], end: "hang" };
  }
  if (ref && /budget/i.test(question)) {
    return {
      deltas: [
        `The budget is due Friday [${ref}].\n`,
        "::: proposal work-item\ntitle: Send the budget\ndue: 2026-12-23\n---\nFinish the numbers first.\n:::\n",
        "::: proposal note\ntitle: Budget summary\n---\nDue Friday.\n:::\n",
        "::: proposal job\ntitle: Count the harvest\n---\nWrite the counts to harvest.md\n:::\n",
      ],
    };
  }
  return `You asked: ${question}`;
});

const PUSHED = "a".repeat(40);
const DESTINATION = "github.com/acme/garden";
const ISSUE = {
  id: 1,
  number: 1,
  title: "Slugs in the lettuce",
  state: "open",
  html_url: "https://github.com/acme/garden/issues/1",
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  closed_at: null,
  labels: [],
  user: { login: "octo", id: 1 },
};

/** Waits for the owner's review, in the repository of the front desk. */
const PULL = {
  id: 900,
  number: 12,
  state: "open",
  title: "New roof for the shed",
  body: "",
  html_url: "https://github.com/acme/yard/pull/12",
  user: { login: "ana", id: 4 },
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  closed_at: null,
  merged_at: null,
  requested_reviewers: [{ login: "octo", id: 1 }],
  head: { ref: "roof", sha: PUSHED },
  base: { ref: "main", sha: "b".repeat(40) },
};
/** Comments that were sent. */
const comments: { path: string; body: unknown }[] = [];

/** A scratch folder whose work can be "pushed": nothing leaves, it only says so. */
class ShedProvider extends ScratchSandboxProvider {
  deliveryModes(_sandbox: unknown, scope: DeliveryScope = {}) {
    return scope.destinations?.includes(DESTINATION)
      ? [{ id: "push", label: `Push to ${DESTINATION}`, destination: DESTINATION }]
      : [];
  }
  async prepare() {
    return { params: { head: PUSHED }, summary: `Push the harvest to ${DESTINATION}` };
  }
  async deliver() {
    return {
      summary: `Pushed the harvest to ${DESTINATION}`,
      meta: { destination: DESTINATION, branch: "deskos/harvest", pushed: PUSHED, into: "main" },
    };
  }
}

/** Has one issue and the one pushed branch, and takes pull requests. */
const github = async (href: string, init: RequestInit) => {
  if (new Headers(init.headers).get("authorization")?.endsWith("-refused")) {
    return Response.json({ message: "Bad credentials" }, { status: 401 });
  }
  if (new URL(href).pathname === "/graphql") {
    const none = { nodes: [] };
    return Response.json({ data: { repository: { open: none, closed: none } } });
  }
  if (init.method === "POST" && new URL(href).pathname.endsWith("/comments")) {
    comments.push({ path: new URL(href).pathname, body: JSON.parse(String(init.body)) });
    return Response.json({ id: 77, html_url: `${PULL.html_url}#c77` }, { status: 201 });
  }
  if (init.method === "POST") {
    const made = { number: 7, html_url: "https://github.com/acme/garden/pull/7" };
    return Response.json(made, { status: 201 });
  }
  const { pathname } = new URL(href);
  if (pathname.includes("/git/ref/")) return Response.json({ object: { sha: PUSHED } });
  if (pathname === "/repos/acme/yard/pulls") return Response.json([PULL]);
  if (pathname === "/repos/acme/yard/issues") return Response.json([]);
  if (pathname.endsWith("/issues")) return Response.json([ISSUE]);
  if (pathname.endsWith("/actions/runs")) return Response.json({ workflow_runs: [] });
  if (pathname.endsWith("/check-runs")) return Response.json({ check_runs: [] });
  if (/\/(pulls|reviews|comments|commits|deployments)$/.test(pathname)) return Response.json([]);
  return Response.json({ login: "octo", id: 1 });
};

/** Google's sign-in and an empty calendar. The sign-in page itself is played by the spec. */
const google = async (url: URL, init: RequestInit) => {
  if (url.pathname === "/revoke") return Response.json({});
  if (url.pathname === "/token") {
    const form = new URLSearchParams(String(init.body ?? ""));
    // The spec's page hands the permissions back as the code.
    return Response.json({
      access_token: "club-access",
      refresh_token: "club-refresh",
      token_type: "Bearer",
      expires_in: 3600,
      scope: form.get("code") ?? "",
    });
  }
  if (url.pathname.endsWith("/events")) {
    return Response.json({ items: [], nextSyncToken: "s1", timeZone: "UTC" });
  }
  if (url.pathname.endsWith("/calendarList")) {
    return Response.json({ items: [], nextSyncToken: "l1" });
  }
  return Response.json({ id: "me@example.com", summary: "Me", timeZone: "UTC" });
};

const internet = async (href: string, init: RequestInit) => {
  const url = new URL(href);
  return url.host.endsWith("googleapis.com") ? google(url, init) : github(href, init);
};

/** Its own pack: it adds a way to deliver, and nothing to see. */
const shed = definePack({
  manifest: { id: "shed", version: "1.0.0", name: "Shed" },
  features: [
    {
      id: "push",
      register(ctx) {
        ctx.contribute(sandboxProviderPoint, "folder", new ShedProvider());
      },
    },
  ],
});

const garden = definePack({
  manifest: { id: "garden", version: "1.0.0", name: "Garden" },
  features: [
    {
      id: "beds",
      register(ctx) {
        ctx.contribute(panelPoint, "beds", {
          title: "Garden beds",
          component: "core.text",
          description: "North bed needs water.",
        });
        ctx.contribute(panelPoint, "weather", { title: "Weather", component: "garden.weather" });
      },
    },
    {
      id: "context",
      register(ctx) {
        ctx.contribute(contextProviderPoint, "diary", {
          label: "Garden diary",
          collect: async ({ id }) =>
            id !== "pond"
              ? []
              : [
                  {
                    label: "Diary",
                    value: "Drained the <b>pond</b>",
                    observed_at: "2026-01-02T09:00:00Z",
                    activity: "item",
                  },
                  {
                    label: "Delivery",
                    value: "The liner has not come",
                    blocking: true,
                    next: "Call the shop about the liner",
                  },
                ],
        });
      },
    },
  ],
});

const done = fakeClaudeScenarios.success({ text: "Counted the harvest.", costUsd: 0.12 });
const fakeAgent = prepareFakeClaude(
  {
    steps: [
      ...done.steps.slice(0, 1),
      { writeFile: { path: "harvest.md", content: "Tomatoes: 12\nBeans: 30\n" } },
      // The agent's message, then a pause: the job chat can be watched while it runs.
      ...done.steps.slice(1, 2),
      { sleep: 3000 },
      ...done.steps.slice(2),
    ],
  },
  root,
  "agent",
);

// Two screens side by side and three windows to capture.
const screen = (id: string, x: number, primary: boolean) => ({
  id,
  primary,
  bounds: { x, y: 0, width: 1920, height: 1080 },
  workArea: { x, y: 0, width: 1920, height: 1040 },
  scale: 1,
});
const desk = new FakeOsAdapter({
  monitors: [screen("m1", 0, true), screen("m2", 1920, false)],
  windows: [
    {
      id: "w1",
      app: "Editor",
      monitorId: "m1",
      rect: { x: 0, y: 0, width: 960, height: 1040 },
      open: { kind: "app", app: "Editor", path: "/home/me/notes.md" },
    },
    {
      id: "w2",
      app: "Browser",
      monitorId: "m1",
      rect: { x: 960, y: 0, width: 960, height: 1040 },
      open: { kind: "url", url: "https://example.com/docs" },
    },
    {
      id: "w3",
      app: "Files",
      monitorId: "m2",
      rect: { x: 1920, y: 0, width: 1920, height: 1040 },
      open: { kind: "folder", path: "/home/me/garden" },
    },
  ],
});

const keychain = new FakeKeychain();
keychain.poke(TOKEN_ACCOUNT, token);

const daemon = await Daemon.start({
  configDir,
  keychain,
  catalog: new PackCatalog([garden, shed]),
  port,
  agentRunner: new ClaudeCodeRunner({
    command: fakeAgent.command,
    prefixArgs: fakeAgent.args,
    env: fakeAgent.env,
  }),
  chatModel,
  os: desk,
  connectorProviders: builtInConnectors({ fetch: internet }),
  staticDir: path.resolve(import.meta.dirname, "..", "dist"),
  onError: (err) => console.error("daemon error:", err),
});

await daemon.workspace("home")?.setConnectorToken("gh", "token", OWNER);
await daemon.workspace("desk")?.setConnectorToken("yard-gh", "token", OWNER);

for (const text of [
  "The bench is painted.",
  "The <b>hose</b> leaks. Can you fix it by tomorrow?",
]) {
  // "Tomorrow" is a date only when the message has one.
  const paste = { text, from: "Kim", channel: "yard", at: new Date().toISOString() };
  await daemon.workspace("desk")?.addPaste("notes", paste, OWNER);
}

const control = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://control");
  const reply = (status: number, body: unknown) =>
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (req.method === "POST" && url.pathname === "/press") {
    // The owner pressing a global hotkey anywhere on the desk.
    try {
      reply(200, { pressed: desk.press(url.searchParams.get("combo") ?? "") });
    } catch {
      reply(400, { error: "bad combo" });
    }
    return;
  }
  if (req.method === "GET" && url.pathname === "/comments") {
    reply(200, comments);
    return;
  }
  if (req.method === "GET" && url.pathname === "/desk") {
    reply(200, { calls: desk.calls, hotkeys: desk.hotkeys });
    return;
  }
  if (req.method === "POST" && url.pathname === "/desk") {
    // Placement off is what an OS DeskOS cannot drive yet looks like.
    desk.caps = { ...desk.caps, windowLayout: url.searchParams.get("place") !== "0" };
    reply(200, { capabilities: desk.capabilities() });
    return;
  }
  if (req.method === "POST" && url.pathname === "/thread") {
    // A note about the pond, written by hand outside DeskOS.
    const title = url.searchParams.get("title") ?? "Untitled";
    writeNote("work", `Threads/${title}.md`, [
      `id: thread-${title.length}`,
      "type: thread",
      `title: ${title}`,
      "work_item: pond",
    ]);
    reply(200, {});
    return;
  }
  if (req.method !== "POST" || url.pathname !== "/seed") {
    res.writeHead(404).end();
    return;
  }
  const runtime = daemon.workspace(url.searchParams.get("workspace") ?? "");
  if (!runtime) {
    res.writeHead(400).end();
    return;
  }
  runtime.approvals
    .submit({
      title: url.searchParams.get("title") ?? "Untitled",
      summary: "Seeded by the e2e harness",
      action: {
        type: "note.share",
        target: "chat:garden-club",
        params: { text: "Tomatoes are in" },
      },
      requested_by: { type: "feature", id: "garden/beds" },
      source: "garden/beds",
    })
    .then(
      (p) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(p)),
      () => res.writeHead(500).end(),
    );
});
await new Promise<void>((resolve) => control.listen(port + 1, "127.0.0.1", resolve));

console.log(`e2e daemon on ${daemon.url}`);

const stop = () => {
  control.close();
  daemon.stop(0).finally(() => {
    rmSync(root, { recursive: true, force: true });
    process.exit(0);
  });
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
