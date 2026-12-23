/** M2-T06: delivering a worktree's work back to the branch it came from. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runProcess, type Sandbox } from "@deskos/core";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import {
  GitError,
  MERGE_MODE,
  MergeConflictError,
  WorkChangedError,
  WorktreeSandboxProvider,
} from "./index.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const signal = new AbortController().signal;
const emptyConfig = path.join(mkdtempSync(path.join(os.tmpdir(), "deskos-gitcfg-")), "gitconfig");
writeFileSync(emptyConfig, "");
/** No user or system config at all: no identity, no signing, no hooks, no autocrlf. */
const hermetic = { GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1" };
const asTester = {
  ...hermetic,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runProcess("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    env: { ...process.env, ...asTester },
  });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

const read = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

async function setup(opts: { identity?: boolean } = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const workspace = path.join(t.dir, "workspace");
  const repo = path.join(workspace, "app");
  mkdirSync(repo, { recursive: true });
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "core.autocrlf", "false"], repo);
  writeFileSync(path.join(repo, "readme.md"), "hello\n");
  writeFileSync(path.join(repo, "shared.txt"), "one\ntwo\nthree\n");
  await git(["add", "-A"], repo);
  await git(["commit", "-q", "-m", "first"], repo);
  const provider = new WorktreeSandboxProvider({
    env: opts.identity === false ? hermetic : asTester,
  });
  const box = await provider.create(
    {
      jobId: "job-1",
      workspaceId: "ws",
      target: repo,
      root: path.join(workspace, ".deskos", "sandboxes"),
      allowedRoots: [workspace],
    },
    signal,
  );
  const prepare = () => provider.prepare(box, { mode: MERGE_MODE, message: "Agent run: tidy" });
  const deliver = (params: Readonly<Record<string, string>>) =>
    provider.deliver(box, { mode: MERGE_MODE, params });
  const head = async (ref = "main") => (await git(["rev-parse", ref], repo)).trim();
  return { t, workspace, repo, provider, box, prepare, deliver, head };
}

describe("worktree delivery", () => {
  it("offers a merge back into the branch the job started from, or nothing when detached", async () => {
    const s = await setup();
    expect(s.box.meta?.into).toBe("main");
    expect(await s.provider.deliveryModes(s.box)).toEqual([
      { id: "merge", label: "Merge into main" },
    ]);
    const detached = { ...s.box, meta: { ...s.box.meta } } as Sandbox & {
      meta: Record<string, string>;
    };
    delete detached.meta.into;
    expect(await s.provider.deliveryModes(detached)).toEqual([]);
    await expect(s.provider.prepare(detached, { mode: MERGE_MODE, message: "x" })).rejects.toThrow(
      /no into/,
    );
    await expect(s.provider.prepare(s.box, { mode: "upload", message: "x" })).rejects.toThrow(
      /unknown delivery mode/,
    );
  });

  it("prepare commits the agent's uncommitted work and names that commit", async () => {
    const s = await setup();
    await expect(s.prepare()).rejects.toThrow(/nothing to deliver/);
    writeFileSync(path.join(s.box.path, "new.md"), "added\n");
    const prepared = await s.prepare();
    expect(prepared.params.into).toBe("main");
    expect(prepared.params.base).toBe(s.box.meta?.base);
    expect(prepared.params.head).toMatch(/^[0-9a-f]{40}$/);
    expect(prepared.params.head).not.toBe(prepared.params.base);
    expect(prepared.summary).toBe(
      `Merge deskos/job1 (${prepared.params.head?.slice(0, 12)}) into main`,
    );
    expect((await git(["log", "-1", "--format=%s"], s.box.path)).trim()).toBe("Agent run: tidy");
    // Preparing again with nothing new names the same commit.
    expect((await s.prepare()).params.head).toBe(prepared.params.head);
  });

  it("fast-forwards the checked-out branch, updating its files", async () => {
    const s = await setup();
    writeFileSync(path.join(s.box.path, "new.md"), "added\n");
    const prepared = await s.prepare();
    const result = await s.deliver(prepared.params);
    expect(await s.head()).toBe(prepared.params.head);
    expect(result).toEqual({
      summary: `Merged into main at ${prepared.params.head?.slice(0, 12)}`,
      meta: { into: "main", merged: prepared.params.head },
    });
    expect(read(path.join(s.repo, "new.md"))).toBe("added\n");
    // Cleaning up afterwards loses nothing: the work is on main.
    await s.provider.destroy(s.box);
    expect((await git(["log", "-1", "--format=%s", "main"], s.repo)).trim()).toBe(
      "Agent run: tidy",
    );
  });

  it("merges a branch that moved meanwhile, then fast-forwards it", async () => {
    const s = await setup();
    writeFileSync(path.join(s.box.path, "new.md"), "added\n");
    const prepared = await s.prepare();
    writeFileSync(path.join(s.repo, "readme.md"), "hello from main\n");
    await git(["commit", "-q", "-am", "owner work"], s.repo);
    const result = await s.deliver(prepared.params);
    const main = await s.head();
    expect(main).toBe(result.meta?.merged);
    expect(
      (await git(["rev-list", "--parents", "-n", "1", main], s.repo)).trim().split(" "),
    ).toHaveLength(3);
    expect(read(path.join(s.repo, "new.md"))).toBe("added\n");
    expect(read(path.join(s.repo, "readme.md"))).toBe("hello from main\n");
  });

  it("deliveries approved together land one after another, none refused (M2 exit demo)", async () => {
    const s = await setup();
    const boxes = [s.box];
    for (const jobId of ["job-2", "job-3"]) {
      boxes.push(
        await s.provider.create(
          {
            jobId,
            workspaceId: "ws",
            target: s.repo,
            root: path.join(s.workspace, ".deskos", "sandboxes"),
            allowedRoots: [s.workspace],
          },
          signal,
        ),
      );
    }
    const prepared: Awaited<ReturnType<typeof s.prepare>>[] = [];
    for (const [i, box] of boxes.entries()) {
      writeFileSync(path.join(box.path, `file-${i}.md`), `from job ${i}\n`);
      prepared.push(await s.provider.prepare(box, { mode: MERGE_MODE, message: `job ${i}` }));
    }
    const results = await Promise.all(
      boxes.map((box, i) =>
        s.provider.deliver(box, { mode: MERGE_MODE, params: prepared[i]?.params ?? {} }),
      ),
    );
    expect(results).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(read(path.join(s.repo, `file-${i}.md`))).toBe(`from job ${i}\n`);
    }
  });

  it("a conflict leaves the branch and the sandbox as they were", async () => {
    const s = await setup();
    writeFileSync(path.join(s.box.path, "shared.txt"), "one\nTWO from the agent\nthree\n");
    const prepared = await s.prepare();
    writeFileSync(path.join(s.repo, "shared.txt"), "one\nTWO from the owner\nthree\n");
    await git(["commit", "-q", "-am", "owner work"], s.repo);
    const before = await s.head();
    await expect(s.deliver(prepared.params)).rejects.toThrow(MergeConflictError);
    expect(await s.head()).toBe(before);
    expect((await git(["rev-parse", "HEAD"], s.box.path)).trim()).toBe(prepared.params.head);
    expect((await git(["status", "--porcelain"], s.box.path)).trim()).toBe("");
  });

  it("refuses when the work is not what was approved", async () => {
    const s = await setup();
    writeFileSync(path.join(s.box.path, "new.md"), "added\n");
    const prepared = await s.prepare();
    const before = await s.head();
    await expect(s.deliver({ ...prepared.params, into: "release" })).rejects.toThrow(
      WorkChangedError,
    );
    await expect(s.deliver({ ...prepared.params, head: "main" })).rejects.toThrow(WorkChangedError);
    await expect(s.deliver({ into: "main" })).rejects.toThrow(WorkChangedError);
    writeFileSync(path.join(s.box.path, "new.md"), "edited after approval\n");
    await expect(s.deliver(prepared.params)).rejects.toThrow(/uncommitted edits/);
    await git(["commit", "-q", "-am", "sneaky"], s.box.path);
    await expect(s.deliver(prepared.params)).rejects.toThrow(/new commits/);
    expect(await s.head()).toBe(before);
    await expect(
      s.provider.deliver(s.box, { mode: "upload", params: prepared.params }),
    ).rejects.toThrow(/unknown delivery mode/);
  });

  it("moves a branch that is not checked out without touching the owner's files", async () => {
    const s = await setup();
    writeFileSync(path.join(s.box.path, "new.md"), "added\n");
    const prepared = await s.prepare();
    await git(["switch", "-q", "-c", "elsewhere"], s.repo);
    await s.deliver(prepared.params);
    expect(await s.head("main")).toBe(prepared.params.head);
    expect((await git(["branch", "--show-current"], s.repo)).trim()).toBe("elsewhere");
    expect(existsSync(path.join(s.repo, "new.md"))).toBe(false);
  });

  it("never overwrites the owner's uncommitted edits", async () => {
    const s = await setup();
    writeFileSync(path.join(s.box.path, "shared.txt"), "agent version\n");
    const prepared = await s.prepare();
    writeFileSync(path.join(s.repo, "shared.txt"), "owner's unsaved work\n");
    const before = await s.head();
    await expect(s.deliver(prepared.params)).rejects.toThrow(GitError);
    expect(await s.head()).toBe(before);
    expect(read(path.join(s.repo, "shared.txt"))).toBe("owner's unsaved work\n");
  });

  it("runs no hooks and commits without a configured identity", async () => {
    const s = await setup({ identity: false });
    const marker = path.join(s.t.dir, "hook-ran");
    const hooks = path.join(s.repo, ".git", "hooks");
    for (const name of ["pre-commit", "commit-msg", "post-commit", "post-merge"]) {
      writeFileSync(
        path.join(hooks, name),
        `#!/bin/sh\necho ${name} >> "${marker.replace(/\\/g, "/")}"\n`,
        {
          mode: 0o755,
        },
      );
    }
    writeFileSync(path.join(s.box.path, "new.md"), "added\n");
    const prepared = await s.prepare();
    expect((await git(["log", "-1", "--format=%an <%ae>"], s.box.path)).trim()).toBe(
      "DeskOS <deskos@localhost>",
    );
    await s.deliver(prepared.params);
    expect(existsSync(marker)).toBe(false);
    // Control: the same hooks do run for an ordinary commit here.
    writeFileSync(path.join(s.repo, "readme.md"), "control\n");
    await git(["commit", "-q", "-am", "control"], s.repo);
    expect(read(marker)).toContain("pre-commit");
  });
});
