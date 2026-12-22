/** M2-T04: the queue and review API over a real daemon. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentEvent, AgentRunner, AgentRunRequest } from "@deskos/core";
import { PackCatalog } from "@deskos/core";
import { swePack } from "@deskos/pack-swe";
import { FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon } from "./daemon.ts";

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON in assertions; the expectations check the shapes.
type Loose = any;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const at = "2026-01-01T00:00:00.000Z";

/** Writes `out.md` in the sandbox and succeeds, or waits for the abort when `hang` is set. */
class TestRunner implements AgentRunner {
  hang = false;
  readonly prompts: string[] = [];
  run(req: AgentRunRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    this.prompts.push(req.prompt);
    const hang = this.hang;
    return (async function* () {
      yield { kind: "started", at, session_id: "s-1", model: null } as AgentEvent;
      if (hang) {
        await new Promise<void>((r) => {
          if (signal.aborted) r();
          else signal.addEventListener("abort", () => r(), { once: true });
        });
      } else {
        writeFileSync(path.join(req.cwd, "out.md"), "first line\nsecond line\n");
        yield { kind: "text", at, text: "Wrote out.md" } as AgentEvent;
      }
      yield {
        kind: "finished",
        at,
        outcome: hang ? "cancelled" : "success",
        subtype: null,
        session_id: "s-1",
        cost_usd: 0.1,
        tokens: { input: 1, output: 2 },
        turns: 1,
        exit_code: 0,
        result: hang ? null : "Wrote out.md.",
        errors: [],
      } as AgentEvent;
    })();
  }
}

async function setup(opts: { jobs?: Record<string, unknown> } = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const configDir = path.join(t.dir, "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({
      workspaces: [
        {
          id: "a",
          name: "A",
          type: "side-project",
          path: path.join(t.dir, "a"),
          packs: ["swe"],
          ...(opts.jobs ? { jobs: opts.jobs } : {}),
        },
        { id: "b", name: "B", type: "personal", path: path.join(t.dir, "b") },
      ],
    }),
  );
  const runner = new TestRunner();
  const errors: unknown[] = [];
  const daemon = await Daemon.start({
    configDir,
    keychain: new FakeKeychain(),
    catalog: new PackCatalog([swePack]),
    port: 0,
    agentRunner: runner,
    onError: (e) => errors.push(e),
  });
  cleanups.push(() => daemon.stop(0));
  const call = async (method: string, p: string, body?: unknown, auth = true) => {
    const headers: Record<string, string> = {};
    if (auth) headers.authorization = `Bearer ${daemon.token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${daemon.url}/api${p}`, {
      method,
      headers,
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as Loose };
  };
  const create = async (extra: Record<string, unknown> = {}, ws = "a") =>
    call("POST", `/workspaces/${ws}/jobs`, {
      title: "Write notes",
      instructions: "Write out.md",
      provider: "core.scratch",
      ...extra,
    });
  const until = async (ws: string, id: string, state: string) => {
    for (let i = 0; i < 500; i++) {
      const r = await call("GET", `/workspaces/${ws}/jobs/${id}`);
      if (r.json.job?.state === state) return r.json.job;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error(`job ${id} never reached ${state}`);
  };
  return { daemon, runner, errors, call, create, until, t };
}

describe("job routes", () => {
  it("need the token", async () => {
    const s = await setup();
    expect((await s.call("GET", "/workspaces/a/jobs", undefined, false)).status).toBe(401);
    expect((await s.call("POST", "/workspaces/a/jobs", {}, false)).status).toBe(401);
  });

  it("list the sandbox providers a workspace can use", async () => {
    const s = await setup();
    expect((await s.call("GET", "/workspaces/a/sandbox-providers")).json.providers).toEqual([
      { id: "core.scratch", label: "Scratch folder" },
      { id: "swe.git-worktree", label: "Git worktree" },
    ]);
    expect((await s.call("GET", "/workspaces/b/sandbox-providers")).json.providers).toEqual([
      { id: "core.scratch", label: "Scratch folder" },
    ]);
    expect((await s.call("GET", "/workspaces/zzz/sandbox-providers")).status).toBe(404);
  });

  it("give each workspace its pack's words", async () => {
    const s = await setup();
    const a = (await s.call("GET", "/workspaces/a/vocabulary")).json.vocabulary;
    expect(a.job).toEqual({ singular: "Agent run", plural: "Agent runs" });
    expect(a.sandbox).toEqual({ singular: "Worktree", plural: "Worktrees" });
    const b = (await s.call("GET", "/workspaces/b/vocabulary")).json.vocabulary;
    expect(b.job).toEqual({ singular: "Job", plural: "Jobs" });
    expect(Object.keys(b)).toHaveLength(9);
  });

  it("create a job, run it to review, and show its log and diff", async () => {
    const s = await setup();
    const created = await s.create({ budget: { max_cost_usd: 2 } });
    expect(created.status).toBe(201);
    expect(created.json.job).toMatchObject({
      title: "Write notes",
      source: "user",
      provider: "core.scratch",
      budget: { max_cost_usd: 2 },
    });
    const id = created.json.job.id;
    const job = await s.until("a", id, "review");
    expect(job).toMatchObject({ last_run: { result: "Wrote out.md." }, changes: { files: 1 } });

    const list = await s.call("GET", "/workspaces/a/jobs");
    expect(list.json.jobs.map((j: Loose) => j.id)).toEqual([id]);

    const log = await s.call("GET", `/workspaces/a/jobs/${id}/log`);
    expect(log.json.entries.map((e: Loose) => e.kind)).toEqual(["started", "text", "finished"]);
    expect(log.json.total).toBe(3);
    const tail = await s.call("GET", `/workspaces/a/jobs/${id}/log?limit=1`);
    expect(tail.json.entries.map((e: Loose) => e.kind)).toEqual(["finished"]);
    expect((await s.call("GET", `/workspaces/a/jobs/${id}/log?limit=0`)).status).toBe(400);

    const diff = await s.call("GET", `/workspaces/a/jobs/${id}/diff`);
    expect(diff.json.diff.files).toEqual([
      { path: "out.md", status: "added", additions: 2, deletions: 0 },
    ]);
    expect(diff.json.diff.patch).toContain("+second line");

    const audit = await s.call("GET", "/workspaces/a/audit?action=job.created");
    expect(audit.json.entries[0]).toMatchObject({ actor: { type: "user", id: "owner" } });
  });

  it("refuse bad job input", async () => {
    const s = await setup();
    const bad = [
      {},
      { title: "", instructions: "x", provider: "core.scratch" },
      { title: "x", instructions: "   ", provider: "core.scratch" },
      { title: "x", instructions: "x", provider: "core.scratch", extra: 1 },
      { title: "x", instructions: "x", provider: "core.scratch", budget: { max_cost_usd: -1 } },
      { title: "x", instructions: "x", provider: "core.scratch", budget: { max_turns: 3 } },
      { title: "x".repeat(201), instructions: "x", provider: "core.scratch" },
    ];
    for (const body of bad) {
      expect((await s.call("POST", "/workspaces/a/jobs", body)).status).toBe(400);
    }
    expect((await s.call("POST", "/workspaces/a/jobs", "{not json")).status).toBe(400);
    const unknown = await s.create({ provider: "swe.git-worktree" }, "b");
    expect(unknown).toMatchObject({ status: 400, json: { error: "unknown_provider" } });
    expect((await s.call("GET", "/workspaces/a/jobs")).json.jobs).toEqual([]);
  });

  it("say talks to the agent: in review it re-runs; when closed it is 409", async () => {
    const s = await setup();
    const id = (await s.create()).json.job.id;
    await s.until("a", id, "review");
    expect((await s.call("POST", `/workspaces/a/jobs/${id}/say`, { text: " " })).status).toBe(400);
    const said = await s.call("POST", `/workspaces/a/jobs/${id}/say`, {
      text: "Add a third line.",
    });
    expect(said).toMatchObject({ status: 200, json: { result: "sent" } });
    await s.until("a", id, "review");
    expect(s.runner.prompts).toEqual(["Write out.md", "Add a third line."]);
    await s.call("POST", `/workspaces/a/jobs/${id}/reject`);
    expect(await s.call("POST", `/workspaces/a/jobs/${id}/say`, { text: "hi" })).toMatchObject({
      status: 409,
      json: { error: "illegal_transition" },
    });
    expect((await s.call("POST", `/workspaces/b/jobs/${id}/say`, { text: "hi" })).status).toBe(404);
  });

  it("request changes re-runs with the feedback; reject destroys; wrong states are 409", async () => {
    const s = await setup();
    const id = (await s.create()).json.job.id;
    await s.until("a", id, "review");
    expect(
      (await s.call("POST", `/workspaces/a/jobs/${id}/request-changes`, { feedback: " " })).status,
    ).toBe(400);
    const again = await s.call("POST", `/workspaces/a/jobs/${id}/request-changes`, {
      feedback: "Add a third line.",
    });
    expect(again.status).toBe(200);
    await s.until("a", id, "review");
    expect(s.runner.prompts).toEqual(["Write out.md", "Add a third line."]);
    const rejected = await s.call("POST", `/workspaces/a/jobs/${id}/reject`);
    expect(rejected.json.job).toMatchObject({ state: "rejected" });
    expect(rejected.json.job.sandbox).toBeUndefined();
    expect((await s.call("GET", `/workspaces/a/jobs/${id}/diff`)).json.diff).toBeNull();
    const twice = await s.call("POST", `/workspaces/a/jobs/${id}/reject`);
    expect(twice).toMatchObject({
      status: 409,
      json: { error: "illegal_transition", from: "rejected", to: "rejected" },
    });
    expect((await s.call("POST", `/workspaces/a/jobs/${id}/resume`)).status).toBe(409);
    expect((await s.call("POST", `/workspaces/a/jobs/${id}/cancel`, { x: 1 })).status).toBe(400);
  });

  it("no diff while the agent runs; kill switch, resume, discard, cancel", async () => {
    const s = await setup();
    s.runner.hang = true;
    const id = (await s.create()).json.job.id;
    await s.until("a", id, "running");
    expect(await s.call("GET", `/workspaces/a/jobs/${id}/diff`)).toMatchObject({
      status: 409,
      json: { error: "job_running" },
    });
    await s.call("POST", "/automation/pause");
    await s.until("a", id, "interrupted");
    await s.call("POST", "/automation/resume");
    expect((await s.call("GET", `/workspaces/a/jobs/${id}`)).json.job.state).toBe("interrupted");
    s.runner.hang = false;
    expect((await s.call("POST", `/workspaces/a/jobs/${id}/resume`)).status).toBe(200);
    await s.until("a", id, "review");
    expect(s.runner.prompts.at(-1)).toBe("Continue where you left off.");

    s.runner.hang = true;
    const second = (await s.create({ title: "Second" })).json.job.id;
    await s.until("a", second, "running");
    const cancelled = await s.call("POST", `/workspaces/a/jobs/${second}/cancel`);
    expect(cancelled.json.job.state).toBe("cancelled");

    const third = (await s.create({ title: "Third" })).json.job.id;
    await s.until("a", third, "running");
    await s.call("POST", "/automation/pause");
    await s.until("a", third, "interrupted");
    const discarded = await s.call("POST", `/workspaces/a/jobs/${third}/discard`);
    expect(discarded.json.job.state).toBe("cancelled");
    await s.call("POST", "/automation/resume");
  });

  it("a job is only reachable from its own workspace", async () => {
    const s = await setup();
    const id = (await s.create()).json.job.id;
    await s.until("a", id, "review");
    for (const p of [`/jobs/${id}`, `/jobs/${id}/log`, `/jobs/${id}/diff`]) {
      expect(await s.call("GET", `/workspaces/b${p}`)).toMatchObject({
        status: 404,
        json: { error: "unknown_job" },
      });
    }
    expect((await s.call("POST", `/workspaces/b/jobs/${id}/reject`)).status).toBe(404);
    expect((await s.call("GET", "/workspaces/b/jobs")).json.jobs).toEqual([]);
    // Odd ids never reach the file system.
    expect((await s.call("GET", "/workspaces/a/jobs/..%2F..%2Fx")).status).toBe(404);
    expect((await s.call("GET", `/workspaces/a/jobs/${"x".repeat(200)}`)).status).toBe(404);
  });

  it("a record copied in from another workspace is not served", async () => {
    const s = await setup();
    const id = (await s.create()).json.job.id;
    await s.until("a", id, "review");
    const { readFileSync } = await import("node:fs");
    const record = readFileSync(path.join(s.t.dir, "a", ".deskos", "jobs", `${id}.json`), "utf8");
    mkdirSync(path.join(s.t.dir, "b", ".deskos", "jobs"), { recursive: true });
    writeFileSync(path.join(s.t.dir, "b", ".deskos", "jobs", `${id}.json`), record);
    expect((await s.call("GET", `/workspaces/b/jobs/${id}`)).status).toBe(404);
    expect((await s.call("POST", `/workspaces/b/jobs/${id}/reject`)).status).toBe(404);
    expect(await s.call("GET", "/workspaces/b/jobs")).toMatchObject({
      status: 200,
      json: { jobs: [] },
    });
  });
});

describe("post-run tests through the daemon (M2-T05)", () => {
  const node = process.execPath;

  it("run the workspace's command and show the result on the job and in its log", async () => {
    const s = await setup({
      jobs: { test_command: [node, "-e", "console.log('2 passed')"], test_timeout_ms: 60_000 },
    });
    expect((await s.call("GET", "/workspaces/a/job-defaults")).json).toEqual({
      test_command: [node, "-e", "console.log('2 passed')"],
    });
    expect((await s.call("GET", "/workspaces/b/job-defaults")).json).toEqual({
      test_command: null,
    });
    const id = (await s.create()).json.job.id;
    const done = await s.until("a", id, "review");
    expect(done.test_run).toMatchObject({ outcome: "passed", exit_code: 0 });
    const log = (await s.call("GET", `/workspaces/a/jobs/${id}/log`)).json.entries as Loose[];
    expect(log.find((e) => e.kind === "test_finished")).toMatchObject({ stdout: "2 passed\n" });
  });

  it("a job can name its own command or none", async () => {
    const s = await setup({ jobs: { test_command: [node, "-e", "process.exit(1)"] } });
    const own = (await s.create({ test_command: [node, "-e", ""] })).json.job;
    expect(own.test_command).toEqual([node, "-e", ""]);
    const none = (await s.create({ test_command: [] })).json.job;
    expect((await s.until("a", own.id, "review")).test_run.outcome).toBe("passed");
    expect((await s.until("a", none.id, "review")).test_run).toBeUndefined();
  });

  it("refuse a test command that is not a program and arguments", async () => {
    const s = await setup();
    for (const bad of [
      "npm test",
      [""],
      ["npm", 3],
      Array.from({ length: 65 }, () => "x"),
      ["x".repeat(4097)],
    ]) {
      const r = await s.create({ test_command: bad });
      expect(r.status).toBe(400);
    }
    expect((await s.call("GET", "/workspaces/a/jobs")).json.jobs).toEqual([]);
  });
});
