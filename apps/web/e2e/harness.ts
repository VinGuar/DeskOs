/**
 * Starts a real daemon for the Playwright suite: fake keychain, two seeded
 * workspaces, a throwaway pack with panels, the real agent runner on the
 * fake claude binary (it writes one file and succeeds), and the built UI. Also starts a
 * tiny control server so tests can create approval requests while the page
 * is open. Ask (F13) answers come from a scripted fake chat model. Test-only;
 * never shipped.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { ClaudeCodeRunner, definePack, PackCatalog, panelPoint } from "@deskos/core";
import { Daemon, TOKEN_ACCOUNT } from "@deskos/daemon";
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
      },
      {
        id: "home",
        name: "Home projects",
        type: "personal",
        path: path.join(root, "home"),
        // Post-run tests (M2-T05): checks the file the fake agent writes.
        jobs: {
          test_command: [
            process.execPath,
            "-e",
            "const t = require('fs').readFileSync('harvest.md', 'utf8'); console.log('checked ' + t.trim().split(String.fromCharCode(10)).length + ' lines'); process.exit(t.includes('Tomatoes') ? 0 : 1);",
          ],
        },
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

/** Ask's model: cites what it was sent, suggests things, or stalls when asked to. */
const chatModel = new FakeChatModel((req) => {
  const question = req.messages.at(-1)?.content ?? "";
  const ref = req.data?.find((d) => d.relevance === "match")?.ref;
  // "Make this a job" checked: one job card, filled in from the request.
  if (req.system.includes("they want this request done by an agent")) {
    return {
      deltas: [
        "An agent will count the harvest and write it down.\n",
        `::: proposal job\ntitle: Count the harvest\n---\nWrite the counts to harvest.md. ${question}\n:::\n`,
      ],
    };
  }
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

const keychain = new FakeKeychain();
keychain.poke(TOKEN_ACCOUNT, token);

const daemon = await Daemon.start({
  configDir,
  keychain,
  catalog: new PackCatalog([garden]),
  port,
  agentRunner: new ClaudeCodeRunner({
    command: fakeAgent.command,
    prefixArgs: fakeAgent.args,
    env: fakeAgent.env,
  }),
  chatModel,
  staticDir: path.resolve(import.meta.dirname, "..", "dist"),
  onError: (err) => console.error("daemon error:", err),
});

const control = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://control");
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
