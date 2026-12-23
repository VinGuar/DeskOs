/** M4-T06 part 3b-2: from an approved push to an approved pull request, with real git and a scripted GitHub. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HttpFetch } from "@deskos/connector-github";
import { ClaudeCodeRunner, type Job, PackCatalog, runProcess } from "@deskos/core";
import { FakeOsAdapter } from "@deskos/os-fake";
import { createSwePack } from "@deskos/pack-swe";
import { FakeKeychain, fakeClaudeScenarios, makeTempDir, prepareFakeClaude } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { builtInConnectors } from "./connectors.ts";
import { Daemon } from "./daemon.ts";
import { PULL_REQUEST_SOURCE, pullText } from "./pull-requests.ts";
import { OWNER } from "./workspace-runtime.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const COMMIT = "a".repeat(40);
const slashes = (p: string) => p.replace(/\\/g, "/");
const fixture = new URL("../../../packages/pack-swe/src/ssh.fixture.mjs", import.meta.url);
const SSH = `"${slashes(process.execPath)}" "${slashes(fileURLToPath(fixture))}"`;
const on = { capabilities: ["read", "draft", "act"], act_types: ["pull_request.open"] };
const gh = { id: "gh", kind: "vcs", provider: "github", repositories: ["Acme/App"] };
const delivered = (meta: Record<string, string> = {}): NonNullable<Job["delivered"]> => ({
  mode: "push",
  summary: "Pushed",
  at: "2026-01-01T00:00:00.000Z",
  meta: {
    destination: "github.com/acme/app",
    branch: "deskos/one",
    pushed: COMMIT,
    into: "main",
    ...meta,
  },
});

function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const space = path.join(t.dir, "eng");
  const configDir = path.join(t.dir, "config");
  mkdirSync(configDir, { recursive: true });
  const gitconfig = path.join(t.dir, "gitconfig");
  writeFileSync(gitconfig, "");
  const bare = path.join(t.dir, "remote.git");
  const env: Record<string, string> = {
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_SSH_COMMAND: SSH,
    GIT_SSH_VARIANT: "simple",
    DESKOS_TEST_REMOTE: bare,
    DESKOS_TEST_SSH_LOG: path.join(t.dir, "ssh.log"),
  };
  const git = async (args: string[], cwd: string) => {
    const r = await runProcess("git", args, { cwd, env: { ...process.env, ...env } });
    if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const posts: { path: string; body: unknown }[] = [];
  const answer = { status: 201 };
  // Knows the branches of the bare repository, and takes pull requests.
  const github: HttpFetch = async (href, init) => {
    const { pathname } = new URL(href);
    if (init.method === "POST") {
      posts.push({ path: pathname, body: JSON.parse(String(init.body)) });
      const made = { number: 7, html_url: "https://example.test/7" };
      return Response.json(made, { status: answer.status });
    }
    const ref = /\/git\/ref\/(heads\/.+)$/.exec(pathname)?.[1];
    if (!ref) return Response.json({ login: "octo", id: 1 });
    return Response.json({ object: { sha: await git(["rev-parse", `refs/${ref}`], bare) } });
  };
  const scenario = fakeClaudeScenarios.success();
  const [first, ...rest] = scenario.steps;
  if (!first) throw new Error("the scenario has no steps");
  const fake = prepareFakeClaude(
    { ...scenario, steps: [first, { writeFile: { path: "new.md", content: "added\n" } }, ...rest] },
    t.dir,
    "write",
  );
  const keychain = new FakeKeychain();
  const open = async (connector: Record<string, unknown> = { ...gh, ...on }) => {
    writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({
        workspaces: [
          {
            id: "eng",
            name: "Eng",
            type: "side-project",
            path: space,
            packs: ["swe"],
            connectors: [connector],
          },
        ],
      }),
    );
    const daemon = await Daemon.start({
      configDir,
      keychain,
      catalog: new PackCatalog([createSwePack({ env })]),
      port: 0,
      os: new FakeOsAdapter(),
      agentRunner: new ClaudeCodeRunner({
        command: fake.command,
        prefixArgs: fake.args,
        env: fake.env,
      }),
      connectorProviders: builtInConnectors({ fetch: github }),
      syncConnectors: false,
      onError: () => {},
    });
    let stopped = false;
    const stop = async () => {
      if (!stopped) await daemon.stop(0);
      stopped = true;
    };
    cleanups.push(stop);
    const w = daemon.workspace("eng");
    if (!w) throw new Error("workspace did not open");
    const asked = () => w.pending().filter((p) => p.source === PULL_REQUEST_SOURCE);
    return { w, stop, asked };
  };
  /** A job in review whose repository's origin is on GitHub. */
  const reviewed = async (w: Awaited<ReturnType<typeof open>>["w"]) => {
    const repo = path.join(space, "app");
    mkdirSync(repo, { recursive: true });
    await git(["init", "-q", "--bare", "-b", "main", bare], t.dir);
    await git(["init", "-q", "-b", "main"], repo);
    writeFileSync(path.join(repo, "readme.md"), "hello\n");
    await git(["add", "-A"], repo);
    await git(["commit", "-q", "-m", "first"], repo);
    await git(["remote", "add", "origin", "git@github.com:acme/app.git"], repo);
    await git(["push", "-q", "origin", "main"], repo);
    const { id } = await w.jobQueue.create(
      {
        title: "Tidy up",
        instructions: "Tidy",
        source: "test",
        provider: "swe.git-worktree",
        target: repo,
      },
      OWNER,
    );
    await expect
      .poll(async () => (await w.jobQueue.get(id))?.state, { timeout: 20_000 })
      .toBe("review");
    return id;
  };
  /** A job as it is on disk right after its push, before anything was asked. */
  const pushed = async (
    w: Awaited<ReturnType<typeof open>>["w"],
    meta?: Record<string, string>,
  ) => {
    const { id } = await w.jobs.create({ title: "Tidy up", instructions: "Tidy", source: "test" });
    await w.jobs.update(id, { state: "approved", delivered: delivered(meta) });
    return id;
  };
  return { space, open, reviewed, pushed, git, bare, posts, answer };
}

describe("a pull request after a push", () => {
  it("asks for one once the branch is pushed, and opens it only when approved", async () => {
    const s = setup();
    const { w, asked } = await s.open();
    await w.setConnectorToken("gh", "token", OWNER);
    const id = await s.reviewed(w);
    expect(await w.deliveryModes(id)).toEqual([
      { id: "merge", label: "Merge into main" },
      {
        id: "push",
        label: "Push to github.com/acme/app",
        next: expect.stringMatching(/second request .* pull request/),
      },
    ]);
    const push = await w.jobQueue.approve(id, { mode: "push" }, OWNER);
    expect(asked()).toEqual([]);
    await w.approve(push.id);
    await expect.poll(() => asked().length, { timeout: 20_000 }).toBe(1);

    const branch = (await w.jobs.get(id))?.delivered?.meta?.branch as string;
    expect(branch).toMatch(/^deskos\//);
    const commit = await s.git(["rev-parse", `refs/heads/${branch}`], s.bare);
    const [request] = asked();
    if (!request) throw new Error("nothing was asked");
    const said = (await w.jobQueue.get(id))?.last_run?.result;
    expect(said).toBeTruthy();
    expect(request).toMatchObject({
      title: 'Open a pull request for "Tidy up"',
      action: {
        type: "pull_request.open",
        target: "gh:Acme/App",
        params: { title: "Tidy up", text: said, head: branch, commit, base: "main" },
      },
    });
    expect(request.summary).toContain(said);
    await expect.poll(async () => (await w.jobQueue.get(id))?.follow_up?.request).toBe(request.id);
    expect((await w.jobQueue.get(id))?.follow_up).toMatchObject({ title: request.title });
    expect((await w.jobQueue.get(id))?.follow_up?.result).toBeUndefined();
    expect(s.posts).toEqual([]);

    await w.approve(request.id);
    await expect.poll(() => s.posts.length, { timeout: 10_000 }).toBe(1);
    expect(s.posts[0]).toMatchObject({
      path: "/repos/Acme/App/pulls",
      body: { title: "Tidy up", body: said, head: branch, base: "main" },
    });
    await expect.poll(() => w.unsent.list()).toEqual([]);
    await expect
      .poll(async () => (await w.jobQueue.get(id))?.follow_up?.result, { timeout: 10_000 })
      .toMatchObject({ kind: "sent", url: "https://example.test/7" });
  });

  it("notes a rejection on the job", async () => {
    const s = setup();
    const one = await s.open();
    const id = await s.pushed(one.w);
    await one.stop();
    const { w, asked } = await s.open();
    // Decided right away, maybe before the job names the request.
    await expect.poll(() => asked().length, { timeout: 10_000 }).toBe(1);
    await w.reject(asked()[0]?.id as string);
    await expect
      .poll(async () => (await w.jobs.get(id))?.follow_up?.result?.kind, { timeout: 10_000 })
      .toBe("rejected");
  });

  it("notes a request that expired while DeskOS was off", async () => {
    const s = setup();
    const one = await s.open();
    const id = await s.pushed(one.w);
    await one.stop();
    const two = await s.open();
    await expect.poll(async () => (await two.w.jobs.get(id))?.follow_up?.request).toBeTruthy();
    const request = two.asked()[0]?.id as string;
    await two.stop();
    const file = path.join(s.space, ".deskos", "approvals", `${request}.json`);
    const record = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...record, expires_at: "2026-01-01T00:00:00.000Z" }));

    const three = await s.open();
    await expect
      .poll(async () => (await three.w.jobs.get(id))?.follow_up?.result?.kind, { timeout: 10_000 })
      .toBe("expired");
    expect(three.asked()).toEqual([]);
  });

  it("notes at the next start what it stopped before noting", async () => {
    const s = setup();
    const one = await s.open();
    const cut = await s.pushed(one.w);
    const lost = await s.pushed(one.w, { branch: "deskos/two" });
    const at = "2026-01-01T00:00:00.000Z";
    await one.w.jobs.update(cut, { follow_up: { request: "cut", at } });
    await one.w.jobs.update(lost, { follow_up: { request: "lost", at } });
    await one.w.unsent.sending({
      id: "cut",
      workspace_id: "eng",
      created_at: at,
      updated_at: at,
      expires_at: at,
      payload_hash: "0",
      title: "Open a pull request",
      requested_by: { type: "system", id: PULL_REQUEST_SOURCE },
      source: PULL_REQUEST_SOURCE,
      action: { type: "pull_request.open", target: "gh:Acme/App", params: {} },
    });
    await one.stop();
    const { w, asked } = await s.open();
    const result = async (id: string) => (await w.jobs.get(id))?.follow_up?.result;
    await expect
      .poll(() => result(cut), { timeout: 10_000 })
      .toMatchObject({ kind: "uncertain", reason: expect.stringMatching(/being sent/) });
    await expect
      .poll(() => result(lost), { timeout: 10_000 })
      .toMatchObject({ kind: "uncertain", reason: expect.stringMatching(/stopped before/) });
    expect(asked()).toEqual([]);
  });

  it("offers no push while pull requests are off", async () => {
    const s = setup();
    const { w } = await s.open({ ...gh, ...on, act_types: ["comment"] });
    const id = await s.reviewed(w);
    expect((await w.jobQueue.deliveryModes(id)).map((m) => m.id)).toEqual(["merge"]);
  });

  it("asks after a restart when DeskOS stopped right after the push, and only once", async () => {
    const s = setup();
    const one = await s.open();
    const id = await s.pushed(one.w);
    await one.stop();

    const two = await s.open();
    await expect.poll(async () => (await two.w.jobs.get(id))?.follow_up?.request).toBeTruthy();
    const [request] = two.asked();
    expect(two.asked()).toHaveLength(1);
    // Stopped again, this time after asking and before writing it down.
    await two.w.jobs.update(id, { follow_up: undefined });
    await two.stop();

    const three = await s.open();
    await expect
      .poll(async () => (await three.w.jobs.get(id))?.follow_up?.request)
      .toBe(request?.id);
    await three.w.reject(request?.id as string);
    await three.stop();

    const four = await s.open();
    await four.stop();
    expect(four.w.pending()).toEqual([]);
  });

  it("keeps a request waiting while pull requests are off, and shows one that was not sent", async () => {
    const s = setup();
    const one = await s.open();
    await one.w.setConnectorToken("gh", "token", OWNER);
    const id = await s.pushed(one.w);
    await one.stop();
    const two = await s.open();
    await expect.poll(async () => (await two.w.jobs.get(id))?.follow_up?.request).toBeTruthy();
    const request = two.asked()[0];
    if (!request) throw new Error("nothing was asked");
    expect(two.w.blocked(request)).toBeNull();
    await two.stop();

    const off = await s.open(gh);
    expect(off.w.blocked(request)).toMatch(/turned off/);
    await expect(off.w.approve(request.id)).rejects.toThrow(/turned off/);
    await off.stop();

    const back = await s.open();
    await back.w.approve(request.id);
    // There is no such branch: nothing was sent, and the text is kept.
    await expect
      .poll(() => back.w.unsent.list(), { timeout: 10_000 })
      .toMatchObject([{ id: request.id, state: "failed", summary: request.summary }]);
    await expect
      .poll(async () => (await back.w.jobs.get(id))?.follow_up?.result, { timeout: 10_000 })
      .toMatchObject({ kind: "failed", reason: "could not reach GitHub" });
    expect(s.posts).toEqual([]);
  });

  it("says on the job when no request can be made", async () => {
    const s = setup();
    const one = await s.open();
    const id = await s.pushed(one.w, { into: "odd name" });
    await one.stop();
    const two = await s.open();
    await expect
      .poll(async () => await two.w.jobs.get(id))
      .toMatchObject({
        follow_up: { request: null },
        error: expect.stringMatching(/deskos\/one was pushed, but .* branch with that name/),
      });
    expect(two.asked()).toEqual([]);
  });
});

describe("the text of a pull request", () => {
  const run = (result: string | null) => ({
    outcome: "success",
    finished_at: "2026-01-01T00:00:00.000Z",
    cost_usd: null,
    turns: null,
    result,
    errors: [],
  });

  it("takes out hidden characters and likely secrets", () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const text = pullText({ title: "Tidy\n up\u202e", last_run: run(`Used ${secret}\u{e0041}.`) });
    expect(text).toEqual({ title: "Tidy up", text: "Used [redacted]." });
  });

  it("finds a secret that hidden characters split", () => {
    const secret = `ghp_${"a1B2".repeat(4)}\u202e${"a1B2".repeat(5)}`;
    expect(pullText({ title: "x", last_run: run(secret) }).text).toBe("[redacted]");
  });

  it("fits what GitHub takes, without half characters", () => {
    const { title, text } = pullText({
      title: `${"a".repeat(255)}\u{1f600}`,
      last_run: run("b".repeat(70_000)),
    });
    expect(title).toBe("a".repeat(255));
    expect(text).toHaveLength(65_536);
    expect(pullText({ title: "x" }).text).toBe("");
  });
});
