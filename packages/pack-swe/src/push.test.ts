/** M4-T06 part 3b-1: pushing a job's branch, with real git over a stand-in for ssh. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runProcess } from "@deskos/core";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { destinationOf, sameDestination } from "./destination.ts";
import { PUSH_MODE, RemoteError, WorkChangedError, WorktreeSandboxProvider } from "./index.ts";
import { remoteReason } from "./worktree-provider.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const URL = "git@github.com:Acme/App.git";
const PLACE = "github.com/acme/app";
const allowed = { destinations: [PLACE] };
const slashes = (p: string) => p.replace(/\\/g, "/");
const SSH = `"${slashes(process.execPath)}" "${slashes(fileURLToPath(new globalThis.URL("./ssh.fixture.mjs", import.meta.url)))}"`;

async function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const config = path.join(t.dir, "gitconfig");
  writeFileSync(config, "");
  const log = path.join(t.dir, "ssh.log");
  writeFileSync(log, "");
  const bare = path.join(t.dir, "remote.git");
  const env: Record<string, string> = {
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_SSH_COMMAND: SSH,
    GIT_SSH_VARIANT: "simple",
    DESKOS_TEST_REMOTE: bare,
    DESKOS_TEST_SSH_LOG: log,
  };
  const git = async (args: string[], cwd: string) => {
    const r = await runProcess("git", args, { cwd, env: { ...process.env, ...env } });
    if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const workspace = path.join(t.dir, "workspace");
  const repo = path.join(workspace, "app");
  mkdirSync(repo, { recursive: true });
  await git(["init", "-q", "--bare", "-b", "main", bare], t.dir);
  await git(["init", "-q", "-b", "main"], repo);
  writeFileSync(path.join(repo, "readme.md"), "hello\n");
  await git(["add", "-A"], repo);
  await git(["commit", "-q", "-m", "first"], repo);
  await git(["remote", "add", "origin", URL], repo);
  await git(["push", "-q", "origin", "main"], repo);
  const provider = new WorktreeSandboxProvider({ env });
  const start = async () => {
    const box = await provider.create(
      {
        jobId: "job-1",
        workspaceId: "ws",
        target: repo,
        root: path.join(workspace, ".deskos", "sandboxes"),
        allowedRoots: [workspace],
      },
      new AbortController().signal,
    );
    writeFileSync(path.join(box.path, "new.md"), "added\n");
    const prepare = (scope: { destinations?: readonly string[] } = allowed) =>
      provider.prepare(box, { mode: PUSH_MODE, message: "Agent run: tidy", ...scope });
    const deliver = (
      params: Readonly<Record<string, string>>,
      scope: { destinations?: readonly string[] } = allowed,
    ) => provider.deliver(box, { mode: PUSH_MODE, params, ...scope });
    return { box, prepare, deliver };
  };
  const refs = async () =>
    (await git(["for-each-ref", "--format=%(refname) %(objectname)"], bare)).split("\n");
  writeFileSync(log, "");
  return { t, env, git, repo, bare, provider, start, refs, log };
}

describe("pushing a job's branch", () => {
  it("is offered only where the workspace names the destination", async () => {
    const s = await setup();
    const { box, prepare } = await s.start();
    const ids = async (scope?: { destinations?: readonly string[] }) =>
      (await s.provider.deliveryModes(box, scope)).map((m) => m.id);
    expect(await ids()).toEqual(["merge"]);
    expect(await ids({ destinations: [] })).toEqual(["merge"]);
    expect(await ids({ destinations: ["github.com/acme/other"] })).toEqual(["merge"]);
    expect(await s.provider.deliveryModes(box, allowed)).toEqual([
      { id: "merge", label: "Merge into main" },
      { id: "push", label: `Push to ${PLACE}`, destination: PLACE },
    ]);
    await expect(prepare({})).rejects.toThrow(/names no place/);
    // Asking what is possible reaches nobody.
    expect(readFileSync(s.log, "utf8")).toBe("");

    // Pushing somewhere else than reading, or to two places, is not a clear destination.
    await s.git(["remote", "set-url", "--push", "origin", "git@github.com:else/app.git"], s.repo);
    expect(await ids(allowed)).toEqual(["merge"]);
    await s.git(["remote", "set-url", "--push", "origin", URL], s.repo);
    await s.git(["remote", "set-url", "--push", "--add", "origin", "git@x.com:a/b.git"], s.repo);
    expect(await ids(allowed)).toEqual(["merge"]);
  });

  it("uses another remote when only that one leads there, and none when two do", async () => {
    const s = await setup();
    const { box } = await s.start();
    await s.git(["remote", "rename", "origin", "upstream"], s.repo);
    await s.git(["remote", "add", "origin", "git@github.com:me/app.git"], s.repo);
    expect(await s.provider.deliveryModes(box, allowed)).toHaveLength(2);
    await s.git(["remote", "add", "again", URL], s.repo);
    expect(await s.provider.deliveryModes(box, allowed)).toHaveLength(1);
  });

  it("sends exactly the approved commit to the job's branch, and nothing else", async () => {
    const s = await setup();
    const { box, prepare, deliver } = await s.start();
    await s.git(["tag", "-a", "v1", "-m", "mine"], s.repo);
    await s.git(["config", "push.followTags", "true"], s.repo);
    const hook = path.join(s.t.dir, "hook-ran");
    writeFileSync(
      path.join(s.repo, ".git", "hooks", "pre-push"),
      `#!/bin/sh\necho ran > "${slashes(hook)}"\n`,
      { mode: 0o755 },
    );
    const before = await s.refs();
    const prepared = await prepare();
    const head = prepared.params.head as string;
    expect(prepared).toEqual({
      params: {
        head: expect.stringMatching(/^[0-9a-f]{40}$/),
        into: "main",
        base: box.meta?.base,
        branch: "deskos/job1",
        destination: PLACE,
      },
      summary: `Push deskos/job1 (${head.slice(0, 12)}) to ${PLACE}`,
    });
    // Preparing only looks.
    expect(await s.refs()).toEqual(before);
    expect(readFileSync(s.log, "utf8")).not.toContain("receive-pack");

    expect(await deliver(prepared.params)).toEqual({
      summary: `Pushed deskos/job1 to ${PLACE} at ${head.slice(0, 12)}`,
      meta: { destination: PLACE, branch: "deskos/job1", pushed: head, into: "main" },
    });
    expect(await s.refs()).toEqual([`refs/heads/deskos/job1 ${head}`, ...before]);
    expect(existsSync(hook)).toBe(false);
    // The local target branch is not moved by a push.
    expect(await s.git(["rev-parse", "main"], s.repo)).toBe(prepared.params.base);

    // An answer that got lost can be asked for again.
    await deliver(prepared.params);
    // More work moves the branch forward.
    writeFileSync(path.join(box.path, "more.md"), "more\n");
    const next = await prepare();
    await deliver(next.params);
    expect(await s.refs()).toEqual([`refs/heads/deskos/job1 ${next.params.head}`, ...before]);
    // Cleaning up here leaves the pushed branch alone.
    await s.provider.destroy(box);
    expect(await s.refs()).toHaveLength(2);
  });

  it("says when the owner's own unpublished commits would go along", async () => {
    const s = await setup();
    writeFileSync(path.join(s.repo, "readme.md"), "private so far\n");
    await s.git(["commit", "-q", "-am", "mine"], s.repo);
    const { prepare } = await s.start();
    expect((await prepare()).summary).toMatch(
      /\. This also publishes 1 earlier commit of yours not on main there$/,
    );
    // The same when the branch there has moved to a commit not known here.
    const other = path.join(s.t.dir, "other");
    await s.git(["clone", "-q", s.bare, other], s.t.dir);
    writeFileSync(path.join(other, "theirs.md"), "theirs\n");
    await s.git(["add", "-A"], other);
    await s.git(["commit", "-q", "-m", "theirs"], other);
    await s.git(["push", "-q", "origin", "main"], other);
    expect((await prepare()).summary).toMatch(/publishes 1 earlier commit of yours/);
  });

  it("refuses when the work, the branch, or the destination is not what was approved", async () => {
    const s = await setup();
    const { box, prepare, deliver } = await s.start();
    const before = await s.refs();
    const { params } = await prepare();
    for (const change of [
      { branch: "main" },
      { into: "release" },
      { head: "main" },
      { head: params.base as string },
      { destination: "github.com/acme/other" },
    ]) {
      await expect(deliver({ ...params, ...change })).rejects.toThrow(WorkChangedError);
    }
    // The owner took the destination out of the config, or pointed the remote elsewhere.
    await expect(deliver(params, {})).rejects.toThrow(/different destination/);
    await s.git(["remote", "set-url", "origin", "git@github.com:else/app.git"], s.repo);
    await expect(deliver(params)).rejects.toThrow(/different destination/);
    await s.git(["remote", "set-url", "origin", URL], s.repo);
    writeFileSync(path.join(box.path, "new.md"), "edited after approval\n");
    await expect(deliver(params)).rejects.toThrow(/uncommitted edits/);
    await s.git(["commit", "-q", "-am", "sneaky"], box.path);
    await expect(deliver(params)).rejects.toThrow(/new commits/);
    expect(await s.refs()).toEqual(before);
  });

  it("never forces: other work on that branch stays", async () => {
    const s = await setup();
    const { prepare, deliver } = await s.start();
    const { params } = await prepare();
    const other = path.join(s.t.dir, "other");
    await s.git(["clone", "-q", s.bare, other], s.t.dir);
    await s.git(["switch", "-q", "-c", "deskos/job1"], other);
    writeFileSync(path.join(other, "theirs.md"), "theirs\n");
    await s.git(["add", "-A"], other);
    await s.git(["commit", "-q", "-m", "theirs"], other);
    await s.git(["push", "-q", "origin", "deskos/job1"], other);
    const before = await s.refs();
    await expect(deliver(params)).rejects.toThrow(RemoteError);
    expect(await s.refs()).toEqual(before);
    await expect(prepare()).rejects.toThrow(/already has other work on deskos\/job1/);
  });

  it("explains a missing target branch and a remote that refuses", async () => {
    const s = await setup();
    const { box, prepare } = await s.start();
    await s.git(["branch", "-m", "main", "trunk"], s.bare);
    await expect(prepare()).rejects.toThrow(`${PLACE} has no branch main`);
    s.env.DESKOS_TEST_SSH_FAIL = "Permission denied (publickey).";
    // The same settings, read by a provider made after the login stopped working.
    const refused = new WorktreeSandboxProvider({ env: s.env });
    await expect(
      refused.prepare(box, { mode: PUSH_MODE, message: "x", ...allowed }),
    ).rejects.toThrow(/could not look at github\.com\/acme\/app: Permission denied/);
  });
});

describe("destinations", () => {
  it("reads the usual ways to write an address, without its login", () => {
    for (const url of [
      "https://github.com/Acme/App.git",
      "https://github.com/Acme/App",
      "https://github.com:443/Acme/App/",
      "https://someone@GitHub.com/Acme/App.git",
      `https://someone:${"pass"}word@github.com/Acme/App.git`,
      "ssh://git@github.com/Acme/App.git",
      "ssh://git@github.com:22/Acme/App.git",
      "git@github.com:Acme/App.git",
    ]) {
      expect(destinationOf(url)).toBe("github.com/Acme/App");
    }
    expect(destinationOf("https://gitlab.com/group/sub/app.git")).toBe("gitlab.com/group/sub/app");
    expect(sameDestination("github.com/Acme/App", "github.com/acme/app")).toBe(true);
    expect(sameDestination("github.com/acme/app", "github.com/acme/app2")).toBe(false);
  });

  it("does not take anything else for one", () => {
    for (const url of [
      "",
      "http://github.com/acme/app",
      "https://github.com:8443/acme/app",
      "ssh://git@github.com:2222/acme/app",
      "git://github.com/acme/app",
      "https://github.com/app",
      "https://github.com/acme/../app",
      "https://github.com/acme//app",
      "https://github.com/acme/app?x=1",
      "https://evil.example/@github.com/acme/app",
      "https://github.com%2f@evil.example",
      "C:/work/app",
      "/srv/acme/app",
      "../acme/app",
      "ext::sh -c acme/app",
      "--upload-pack=x@github.com:acme/app",
      "git@github.com:/srv/acme/app",
    ]) {
      expect(destinationOf(url)).toBeNull();
    }
  });

  it("keeps logins, control characters, and long talk out of a reason", () => {
    const login = `someone:${"to"}ken@`;
    expect(remoteReason(`fatal: https://${login}github.com/a/b\r\n\u001b[31mno\n`)).toBe(
      "fatal: https://github.com/a/b [31mno",
    );
    expect(remoteReason("")).toBe("no reason given");
    expect(remoteReason("x".repeat(1000))).toHaveLength(403);
  });
});
