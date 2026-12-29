/**
 * F1 through the daemon: real git worktrees from pack-swe, the real agent
 * runner on the fake claude binary, the kill switch, and restarts.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type AgentEvent,
  type AgentRunner,
  type AgentRunRequest,
  type BusEvent,
  ClaudeCodeRunner,
  CONTINUE_PROMPT,
  type JobState,
  PackCatalog,
  runProcess,
} from "@deskos/core";
import { createSwePack, swePack } from "@deskos/pack-swe";
import {
  type FakeClaudeScenario,
  FakeKeychain,
  fakeClaudeScenarios,
  makeTempDir,
  prepareFakeClaude,
} from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon } from "./daemon.ts";
import { OWNER, SCRATCH_PROVIDER_ID } from "./workspace-runtime.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const WORKTREE = "swe.git-worktree";
const gitEnv = (dir: string) => {
  const cfg = path.join(dir, "gitconfig");
  writeFileSync(cfg, "");
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: cfg,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
};

async function git(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const r = await runProcess("git", ["-c", "core.autocrlf=false", ...args], { cwd, env });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function runnerFor(scenario: FakeClaudeScenario, dir: string, name: string): AgentRunner {
  const fake = prepareFakeClaude(scenario, dir, name);
  return new ClaudeCodeRunner({ command: fake.command, prefixArgs: fake.args, env: fake.env });
}

async function start(dir: string, runner: AgentRunner, catalog = new PackCatalog([swePack])) {
  const configDir = path.join(dir, "config");
  mkdirSync(configDir, { recursive: true });
  const space = path.join(dir, "eng");
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({
      workspaces: [{ id: "eng", name: "Eng", type: "side-project", path: space, packs: ["swe"] }],
    }),
  );
  const errors: unknown[] = [];
  const daemon = await Daemon.start({
    configDir,
    keychain: new FakeKeychain(),
    catalog,
    port: 0,
    agentRunner: runner,
    onError: (e) => errors.push(e),
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await daemon.stop(0);
  };
  cleanups.push(stop);
  const w = daemon.workspace("eng");
  if (!w) throw new Error("workspace did not open");
  const latest = new Map<string, JobState>();
  daemon.bus.subscribe(
    "job.state",
    (e: BusEvent) => {
      const p = e.payload as { job_id: string; to: JobState };
      latest.set(p.job_id, p.to);
    },
    { workspaceId: "eng" },
  );
  const waitFor = async (id: string, state: JobState) => {
    for (let i = 0; i < 1500; i++) {
      if (latest.get(id) === state) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    // What the job itself says went wrong, for a failure seen only on CI.
    const job = await w.jobQueue.get(id).catch(() => undefined);
    throw new Error(
      `job ${id} never reached ${state}; last ${latest.get(id)}: ${job?.error ?? "no error"}; ${errors.join("; ")}`,
    );
  };
  return { daemon, w, errors, waitFor, stop, space };
}

async function makeRepo(space: string, env: NodeJS.ProcessEnv): Promise<string> {
  const repo = path.join(space, "app");
  mkdirSync(repo, { recursive: true });
  await git(["init", "-q", "-b", "main"], repo, env);
  writeFileSync(path.join(repo, "readme.md"), "hello\n");
  await git(["add", "-A"], repo, env);
  await git(["commit", "-q", "-m", "first"], repo, env);
  return repo;
}

describe("jobs through the daemon", () => {
  it("three jobs on one repository run in three worktrees and branches (AC1), reject removes one (AC5)", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const env = gitEnv(t.dir);
    const scenario: FakeClaudeScenario = {
      steps: [
        ...fakeClaudeScenarios.success().steps.slice(0, 1),
        { writeFile: { path: "agent-note.md", content: "written by the agent\n" } },
        ...fakeClaudeScenarios.success().steps.slice(1),
      ],
    };
    const s = await start(t.dir, runnerFor(scenario, t.dir, "write"));
    const repo = await makeRepo(s.space, env);
    const jobs = await Promise.all(
      ["one", "two", "three"].map((title) =>
        s.w.jobQueue.create(
          { title, instructions: `Do ${title}`, source: "test", provider: WORKTREE, target: repo },
          OWNER,
        ),
      ),
    );
    for (const j of jobs) await s.waitFor(j.id, "review");
    const done = await Promise.all(jobs.map((j) => s.w.jobQueue.get(j.id)));
    const boxes = done.map((j) => j?.sandbox);
    expect(new Set(boxes.map((b) => b?.path)).size).toBe(3);
    expect(new Set(boxes.map((b) => b?.meta?.branch)).size).toBe(3);
    for (const j of done) {
      expect(j).toMatchObject({ state: "review", changes: { files: 1, additions: 1 } });
      expect(j?.sandbox?.path.startsWith(path.join(s.space, ".deskos", "sandboxes"))).toBe(true);
      expect(readFileSync(path.join(j?.sandbox?.path as string, "agent-note.md"), "utf8")).toBe(
        "written by the agent\n",
      );
    }
    // The main checkout is untouched.
    expect(existsSync(path.join(repo, "agent-note.md"))).toBe(false);
    const branches = async () =>
      (await git(["branch", "--format=%(refname:short)"], repo, env)).trim().split("\n").sort();
    expect(await branches()).toHaveLength(4);

    const first = done[0];
    await s.w.jobQueue.reject(first?.id as string, OWNER);
    expect(existsSync(first?.sandbox?.path as string)).toBe(false);
    expect(await branches()).not.toContain(first?.sandbox?.meta?.branch);
    expect(await branches()).toHaveLength(3);
    expect(s.errors).toEqual([]);
  });

  it("a job whose target is outside the workspace fails without a sandbox", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const env = gitEnv(t.dir);
    const s = await start(t.dir, runnerFor(fakeClaudeScenarios.success(), t.dir, "ok"));
    const outside = await makeRepo(path.join(t.dir, "elsewhere"), env);
    const job = await s.w.jobQueue.create(
      { title: "x", instructions: "x", source: "test", provider: WORKTREE, target: outside },
      OWNER,
    );
    await s.waitFor(job.id, "failed");
    expect((await s.w.jobQueue.get(job.id))?.error).toMatch(/outside this job's allowed folders/);
    expect(await git(["branch", "--format=%(refname:short)"], outside, env)).toBe("main\n");
  });

  it("the kill switch stops running agents; lifting it does not restart them", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const s = await start(t.dir, runnerFor(fakeClaudeScenarios.hanging(), t.dir, "hang"));
    const job = await s.w.jobQueue.create(
      { title: "x", instructions: "x", source: "test", provider: SCRATCH_PROVIDER_ID },
      OWNER,
    );
    await s.waitFor(job.id, "running");
    await s.daemon.pause();
    expect((await s.w.jobQueue.get(job.id))?.state).toBe("interrupted");
    const queued = await s.w.jobQueue.create(
      { title: "y", instructions: "y", source: "test", provider: SCRATCH_PROVIDER_ID },
      OWNER,
    );
    await new Promise((r) => setTimeout(r, 100));
    expect((await s.w.jobQueue.get(queued.id))?.state).toBe("queued");
    await s.daemon.resume();
    await s.waitFor(queued.id, "running");
    expect((await s.w.jobQueue.get(job.id))?.state).toBe("interrupted");
  });

  it("stopping the daemon mid-job leaves it interrupted with its log; the next daemon resumes it (AC2)", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const s = await start(t.dir, runnerFor(fakeClaudeScenarios.hanging(), t.dir, "hang"));
    const job = await s.w.jobQueue.create(
      { title: "x", instructions: "x", source: "test", provider: SCRATCH_PROVIDER_ID },
      OWNER,
    );
    await s.waitFor(job.id, "running");
    // Slow runners can take seconds to start the fake CLI: wait for its session id.
    for (let i = 0; i < 1000 && !(await s.w.jobQueue.get(job.id))?.session_id; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect((await s.w.jobQueue.get(job.id))?.session_id).toBe("fake-session-0001");
    await s.stop();

    const fake = prepareFakeClaude(
      { ...fakeClaudeScenarios.success(), readStdin: true },
      t.dir,
      "after",
    );
    const again = await start(
      t.dir,
      new ClaudeCodeRunner({ command: fake.command, prefixArgs: fake.args, env: fake.env }),
    );
    expect((await again.w.jobQueue.get(job.id))?.state).toBe("interrupted");
    const log = await again.w.jobQueue.log(job.id);
    expect(log[0]).toMatchObject({ kind: "started", session_id: "fake-session-0001" });
    await again.w.jobQueue.resume(job.id, OWNER);
    await again.waitFor(job.id, "review");
    const record = fake.readRecord();
    const argv = record?.argv ?? [];
    expect(argv[argv.indexOf("--resume") + 1]).toBe("fake-session-0001");
    // The prompt goes in on stdin, never on the command line.
    expect(record?.stdin).toBe(CONTINUE_PROMPT);
    expect(argv).not.toContain(CONTINUE_PROMPT);
  });

  it("jobs stay in their workspace", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const configDir = path.join(t.dir, "config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({
        workspaces: [
          { id: "a", name: "A", type: "personal", path: path.join(t.dir, "a") },
          { id: "b", name: "B", type: "personal", path: path.join(t.dir, "b") },
        ],
      }),
    );
    const daemon = await Daemon.start({
      configDir,
      keychain: new FakeKeychain(),
      catalog: new PackCatalog([]),
      port: 0,
      agentRunner: runnerFor(fakeClaudeScenarios.success(), t.dir, "ok"),
    });
    cleanups.push(() => daemon.stop(0));
    const a = daemon.workspace("a");
    const b = daemon.workspace("b");
    if (!a || !b) throw new Error("workspaces did not open");
    const job = await a.jobQueue.create(
      { title: "x", instructions: "x", source: "test", provider: SCRATCH_PROVIDER_ID },
      OWNER,
    );
    for (let i = 0; i < 500 && (await a.jobQueue.get(job.id))?.state !== "review"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect((await a.jobQueue.get(job.id))?.sandbox?.path.startsWith(path.join(t.dir, "a"))).toBe(
      true,
    );
    expect(await b.jobQueue.list()).toEqual([]);
    await expect(b.jobQueue.resume(job.id)).rejects.toThrow(/no such job/);
    // A pack provider id from another workspace's packs is not available here.
    const foreign = await b.jobQueue.create(
      { title: "y", instructions: "y", source: "test", provider: WORKTREE, target: t.dir },
      OWNER,
    );
    for (let i = 0; i < 500 && (await b.jobQueue.get(foreign.id))?.state !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect((await b.jobQueue.get(foreign.id))?.error).toMatch(
      /no sandbox provider swe.git-worktree/,
    );
  });
});

describe("approve and deliver through the daemon (M2-T06)", () => {
  /** Writes one file named after the job's first instruction word, then succeeds. */
  class FileRunner implements AgentRunner {
    run(req: AgentRunRequest): AsyncIterable<AgentEvent> {
      const at = new Date().toISOString();
      return (async function* () {
        yield { kind: "started", at, session_id: "s", model: null } as AgentEvent;
        const name = req.prompt.split(" ")[0] ?? "out";
        writeFileSync(path.join(req.cwd, `${name}.md`), `${name} from the agent\n`);
        yield {
          kind: "finished",
          at,
          outcome: "success",
          subtype: null,
          session_id: "s",
          cost_usd: 0.01,
          tokens: { input: 1, output: 1 },
          turns: 1,
          exit_code: 0,
          result: `Wrote ${name}.md`,
          errors: [],
        } as AgentEvent;
      })();
    }
  }

  it("three parallel jobs on one repository, each approved from Approvals, all land on main (M2 exit)", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const env = gitEnv(t.dir);
    const gitOnly = Object.fromEntries(
      Object.entries(env).filter(([k]) => k.startsWith("GIT_")),
    ) as Record<string, string>;
    const s = await start(
      t.dir,
      new FileRunner(),
      new PackCatalog([createSwePack({ env: gitOnly })]),
    );
    const repo = await makeRepo(s.space, env);
    const call = async (method: string, p: string, body?: unknown) => {
      const res = await fetch(`${s.daemon.url}/api/workspaces/eng${p}`, {
        method,
        headers: {
          authorization: `Bearer ${s.daemon.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      // biome-ignore lint/suspicious/noExplicitAny: parsed JSON checked by the assertions.
      return { status: res.status, json: (await res.json()) as any };
    };
    const ids: string[] = [];
    for (const name of ["alpha", "beta", "gamma"]) {
      const r = await call("POST", "/jobs", {
        title: `Write ${name}`,
        instructions: `${name} please`,
        provider: WORKTREE,
        target: repo,
      });
      expect(r.status).toBe(201);
      ids.push(r.json.job.id);
    }
    for (const id of ids) await s.waitFor(id, "review");
    expect((await call("GET", `/jobs/${ids[0]}/delivery-modes`)).json.modes).toEqual([
      { id: "merge", label: "Merge into main" },
    ]);
    for (const [i, id] of ids.entries()) {
      const asked = await call("POST", `/jobs/${id}/approve`, { mode: "merge" });
      expect(asked.status).toBe(202);
      expect(asked.json.job.delivery).toMatchObject({ mode: "merge" });
      // Approve only asks: nothing has moved yet.
      const title = `Write ${["alpha", "beta", "gamma"][i]}`;
      expect(await git(["log", "--format=%s", "main"], repo, env)).not.toContain(title);
      const inbox = (await call("GET", "/approvals")).json.pending as { id: string }[];
      expect(inbox.map((p) => p.id)).toContain(asked.json.pending_id);
      expect((await call("POST", `/approvals/${asked.json.pending_id}/approve`, {})).status).toBe(
        200,
      );
      await s.waitFor(id, "approved");
      await s.w.jobQueue.idle();
    }
    for (const name of ["alpha", "beta", "gamma"]) {
      expect(readFileSync(path.join(repo, `${name}.md`), "utf8").replace(/\r\n/g, "\n")).toBe(
        `${name} from the agent\n`,
      );
    }
    const subjects = (await git(["log", "--format=%s", "main"], repo, env)).trim().split("\n");
    expect(subjects).toEqual(expect.arrayContaining(["Write alpha", "Write beta", "Write gamma"]));
    // Sandboxes and their branches are gone; only main is left.
    expect((await git(["branch", "--format=%(refname:short)"], repo, env)).trim()).toBe("main");
    for (const id of ids) {
      const job = (await call("GET", `/jobs/${id}`)).json.job;
      expect(job.sandbox).toBeUndefined();
      expect(job.delivered.summary).toMatch(/^Merged into main at [0-9a-f]{12}$/);
    }
    expect(s.errors).toEqual([]);
  });

  it("refuses to approve twice or in the wrong state, and maps it to 409", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const s = await start(t.dir, new FileRunner());
    const job = await s.w.jobQueue.create(
      {
        title: "Scratch",
        instructions: "note please",
        source: "test",
        provider: SCRATCH_PROVIDER_ID,
      },
      OWNER,
    );
    await s.waitFor(job.id, "review");
    const post = (p: string, body: unknown) =>
      fetch(`${s.daemon.url}/api/workspaces/eng/jobs/${job.id}/${p}`, {
        method: "POST",
        headers: { authorization: `Bearer ${s.daemon.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post("approve", { mode: "merge" })).status).toBe(409);
    expect((await post("approve", { extra: 1 })).status).toBe(400);
    expect((await post("approve", {})).status).toBe(202);
    const again = await post("approve", {});
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "cannot_approve" });
  });
});
