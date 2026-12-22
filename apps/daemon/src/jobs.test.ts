/**
 * F1 through the daemon: real git worktrees from pack-swe, the real agent
 * runner on the fake claude binary, the kill switch, and restarts.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type AgentRunner,
  type BusEvent,
  ClaudeCodeRunner,
  CONTINUE_PROMPT,
  type JobState,
  PackCatalog,
  runProcess,
} from "@deskos/core";
import { swePack } from "@deskos/pack-swe";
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

async function start(dir: string, runner: AgentRunner) {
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
    catalog: new PackCatalog([swePack]),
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
    throw new Error(
      `job ${id} never reached ${state}; last ${latest.get(id)}; ${errors.join("; ")}`,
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
    for (let i = 0; i < 200 && !(await s.w.jobQueue.get(job.id))?.session_id; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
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
