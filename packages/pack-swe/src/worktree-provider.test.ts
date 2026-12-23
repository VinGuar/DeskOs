import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AuditLog,
  PackCatalog,
  PackHost,
  runProcess,
  type Sandbox,
  SandboxScopeError,
  sandboxProviderPoint,
} from "@deskos/core";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSwePack,
  GitError,
  parseNameStatus,
  parseNumstat,
  WorktreeSandboxProvider,
} from "./index.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const signal = new AbortController().signal;
// Hermetic: no user or system git config (hooks, autocrlf, signing) leaks into tests.
// An empty file, not the null device: Git for Windows rejects NUL here.
const emptyConfig = path.join(mkdtempSync(path.join(os.tmpdir(), "deskos-gitcfg-")), "gitconfig");
writeFileSync(emptyConfig, "");
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runProcess(
    "git",
    ["-c", "core.longpaths=true", "-c", "core.autocrlf=false", ...args],
    { cwd, env },
  );
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

/** A workspace folder holding one repository with a first commit. */
async function setup(repoName = "app") {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const workspace = path.join(t.dir, "workspace");
  const repo = path.join(workspace, repoName);
  mkdirSync(repo, { recursive: true });
  await git(["init", "-q", "-b", "main"], repo);
  writeFileSync(path.join(repo, "readme.md"), "hello\n");
  writeFileSync(path.join(repo, "keep.txt"), "one\ntwo\nthree\n");
  writeFileSync(path.join(repo, "old-name.txt"), "rename me\nplease\n");
  writeFileSync(path.join(repo, "gone.txt"), "delete me\n");
  await git(["add", "-A"], repo);
  await git(["commit", "-q", "-m", "first"], repo);
  const root = path.join(workspace, ".deskos", "sandboxes");
  const provider = new WorktreeSandboxProvider();
  const spec = (jobId: string, target: string | undefined = repo) => ({
    jobId,
    workspaceId: "ws",
    target,
    root,
    allowedRoots: [workspace],
  });
  return { t, workspace, repo, root, provider, spec };
}

const branches = async (repo: string) =>
  (await git(["branch", "--format=%(refname:short)"], repo)).trim().split("\n").sort();

describe("WorktreeSandboxProvider", () => {
  it("three jobs on one repository get three worktrees and branches that do not interfere", async () => {
    const { repo, provider, spec, root } = await setup();
    const boxes: Sandbox[] = [];
    for (const id of ["job-aaa", "job-bbb", "job-ccc"])
      boxes.push(await provider.create(spec(id), signal));
    expect(boxes.map((b) => b.path)).toEqual(
      ["jobaaa", "jobbbb", "jobccc"].map((n) => path.join(root, n)),
    );
    expect(await branches(repo)).toEqual([
      "deskos/jobaaa",
      "deskos/jobbbb",
      "deskos/jobccc",
      "main",
    ]);
    const base = (await git(["rev-parse", "HEAD"], repo)).trim();
    for (const b of boxes)
      expect(b.meta).toMatchObject({ branch: expect.stringMatching(/^deskos\//), base });

    writeFileSync(path.join(boxes[0]?.path as string, "only-a.txt"), "a\n");
    writeFileSync(path.join(boxes[1]?.path as string, "readme.md"), "changed in b\n");
    const [a, b, c] = await Promise.all(
      boxes.map((x) => provider.diff(x, { maxPatchBytes: 100_000 })),
    );
    expect(a?.files.map((f) => f.path)).toEqual(["only-a.txt"]);
    expect(b?.files.map((f) => f.path)).toEqual(["readme.md"]);
    expect(c?.files).toEqual([]);
    // The main checkout is untouched.
    expect(readFileSync(path.join(repo, "readme.md"), "utf8")).toBe("hello\n");
    expect(existsSync(path.join(repo, "only-a.txt"))).toBe(false);
  });

  it("makes worktrees of one repository one after another, also when asked together", async () => {
    const { t, repo, spec } = await setup();
    // A filter git runs during the checkout says when each `worktree add` is at work.
    const log = path.join(t.dir, "log").replaceAll("\\", "/");
    const slow = `echo start >> '${log}'; sleep 0.3; echo end >> '${log}'; cat`;
    await git(["config", "filter.slow.smudge", slow], repo);
    writeFileSync(path.join(repo, ".gitattributes"), "readme.md filter=slow\n");
    await git(["add", "-A"], repo);
    await git(["commit", "-q", "-m", "attributes"], repo);
    // A provider each: the lock has to hold across workspaces.
    const all = await Promise.all(
      ["job-a", "job-b", "job-c"].map((id) =>
        new WorktreeSandboxProvider().create(spec(id), signal),
      ),
    );
    expect(all).toHaveLength(3);
    const steps = readFileSync(log, "utf8").trim().split(/\s+/);
    expect(steps).toEqual(["start", "end", "start", "end", "start", "end"]);
  });

  it("reports added, modified, deleted, renamed, and binary files", async () => {
    const { provider, spec } = await setup();
    const box = await provider.create(spec("job-diff"), signal);
    const p = (f: string) => path.join(box.path, f);
    writeFileSync(p("new.txt"), "x\ny\n");
    writeFileSync(p("keep.txt"), "one\nTWO\nthree\nfour\n");
    rmSync(p("gone.txt"));
    renameSync(p("old-name.txt"), p("new-name.txt"));
    writeFileSync(p("blob.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    const diff = await provider.diff(box, { maxPatchBytes: 100_000 });
    const byPath = Object.fromEntries(diff.files.map((f) => [f.path, f]));
    expect(byPath["new.txt"]).toEqual({
      path: "new.txt",
      status: "added",
      additions: 2,
      deletions: 0,
    });
    expect(byPath["keep.txt"]).toEqual({
      path: "keep.txt",
      status: "modified",
      additions: 2,
      deletions: 1,
    });
    expect(byPath["gone.txt"]).toMatchObject({ status: "deleted", deletions: 1 });
    expect(byPath["new-name.txt"]).toMatchObject({ status: "renamed", from: "old-name.txt" });
    expect(byPath["blob.bin"]).toEqual({
      path: "blob.bin",
      status: "added",
      additions: null,
      deletions: null,
    });
    expect(diff.patch).toContain("+TWO");
    expect(diff.truncated).toBe(false);
    const small = await provider.diff(box, { maxPatchBytes: 50 });
    expect(small.truncated).toBe(true);
    expect(Buffer.byteLength(small.patch)).toBeLessThanOrEqual(50);
  });

  it("runs nothing the agent set up: not through the .git file, not in a nested repository", async () => {
    const { provider, spec, t } = await setup();
    const box = await provider.create(spec("job-evil"), signal);
    const marker = path.join(t.dir, "ran.txt");
    const script = path.join(t.dir, "ran.mjs");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(marker)}, "ran\\n");
`,
    );
    const slash = (p: string) => p.replaceAll("\\", "/");
    const command = `"${slash(process.execPath)}" "${slash(script)}"`;
    // Two repositories of the agent's, each with a command git would run.
    for (const name of ["evil", "sub"]) {
      const dir = path.join(box.path, name);
      mkdirSync(dir);
      await git(["init", "-q"], dir);
      writeFileSync(path.join(dir, "x.txt"), "x\n");
      await git(["add", "-A"], dir);
      await git(["commit", "-q", "-m", "x"], dir);
      await git(["config", "core.fsmonitor", command], dir);
      writeFileSync(path.join(dir, "x.txt"), "changed\n");
    }
    // The sandbox's own .git file now names one of them. Windows keeps it hidden: replace it.
    rmSync(path.join(box.path, ".git"));
    writeFileSync(path.join(box.path, ".git"), "gitdir: ./evil/.git\n");
    writeFileSync(path.join(box.path, "readme.md"), "agent work\n");
    const diff = await provider.diff(box, { maxPatchBytes: 100_000 });
    expect(diff.files.map((f) => f.path)).toContain("readme.md");
    await provider.prepare(box, { mode: "merge", message: "Agent run" });
    expect(existsSync(marker)).toBe(false);
  });

  it("destroy removes the worktree and its branch, and can run twice", async () => {
    const { repo, provider, spec } = await setup();
    const box = await provider.create(spec("job-gone"), signal);
    writeFileSync(path.join(box.path, "dirty.txt"), "uncommitted\n");
    await provider.destroy(box);
    expect(existsSync(box.path)).toBe(false);
    expect(await branches(repo)).toEqual(["main"]);
    expect(
      (await git(["worktree", "list", "--porcelain"], repo)).match(/^worktree /gm),
    ).toHaveLength(1);
    await provider.destroy(box);
  });

  it("destroy cleans up after a worktree folder deleted by hand", async () => {
    const { repo, provider, spec } = await setup();
    const box = await provider.create(spec("job-hand"), signal);
    rmSync(box.path, { recursive: true, force: true });
    await provider.destroy(box);
    expect(await branches(repo)).toEqual(["main"]);
  });

  it("never deletes a branch DeskOS did not create", async () => {
    const { repo, provider, spec } = await setup();
    const box = await provider.create(spec("job-x"), signal);
    const forged = { ...box, meta: { ...box.meta, branch: "main" } };
    await expect(provider.destroy(forged)).rejects.toThrow(/did not create/);
    expect(await branches(repo)).toContain("main");
  });

  it("refuses targets outside the allowed folders, relative targets, and folders that are not repositories", async () => {
    const { t, provider, spec, workspace } = await setup();
    const outside = path.join(t.dir, "elsewhere");
    mkdirSync(outside, { recursive: true });
    await git(["init", "-q", "-b", "main"], outside);
    await expect(provider.create(spec("j1", outside), signal)).rejects.toBeInstanceOf(
      SandboxScopeError,
    );
    await expect(provider.create(spec("j2", "app"), signal)).rejects.toThrow(/absolute/);
    // Spread, not spec("j3", undefined): an explicit undefined would pick the default target.
    await expect(provider.create({ ...spec("j3"), target: undefined }, signal)).rejects.toThrow(
      /absolute/,
    );
    const plain = path.join(workspace, "notes");
    mkdirSync(plain);
    // Not a repository (the temp folder is outside any repository).
    await expect(provider.create(spec("j4", plain), signal)).rejects.toBeInstanceOf(GitError);
  });

  it("refuses a folder inside the workspace whose repository root is outside it", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const repo = path.join(t.dir, "big-repo");
    const workspace = path.join(repo, "docs", "space");
    mkdirSync(workspace, { recursive: true });
    await git(["init", "-q", "-b", "main"], repo);
    writeFileSync(path.join(workspace, "a.md"), "a\n");
    await git(["add", "-A"], repo);
    await git(["commit", "-q", "-m", "x"], repo);
    const provider = new WorktreeSandboxProvider();
    await expect(
      provider.create(
        {
          jobId: "j",
          workspaceId: "w",
          target: workspace,
          root: path.join(t.dir, "boxes"),
          allowedRoots: [workspace],
        },
        signal,
      ),
    ).rejects.toBeInstanceOf(SandboxScopeError);
  });

  it("works with spaces and non-ASCII characters in paths", async () => {
    const { repo, provider, spec } = await setup("my app, ünïcödé 项目");
    const box = await provider.create(spec("job-unicode"), signal);
    writeFileSync(path.join(box.path, "naïve file.txt"), "x\n");
    const diff = await provider.diff(box, { maxPatchBytes: 10_000 });
    expect(diff.files.map((f) => f.path)).toEqual(["naïve file.txt"]);
    await provider.destroy(box);
    expect(await branches(repo)).toEqual(["main"]);
  });

  it("checks out paths longer than 260 characters", async () => {
    const { repo, provider, spec } = await setup();
    const deep = path.join(
      repo,
      ...Array.from({ length: 12 }, (_, i) => `segment-number-${i}-padding`),
    );
    mkdirSync(deep, { recursive: true });
    writeFileSync(path.join(deep, "deep-file-with-a-long-name.txt"), "deep\n");
    await git(["add", "-A"], repo);
    await git(["commit", "-q", "-m", "deep"], repo);
    const box = await provider.create(spec("job-long"), signal);
    const copy = path.join(box.path, path.relative(repo, deep), "deep-file-with-a-long-name.txt");
    expect(copy.length).toBeGreaterThan(260);
    // Line endings follow the user's own git config (core.autocrlf), as in their normal checkout.
    expect(readFileSync(copy, "utf8").replace(/\r\n/g, "\n")).toBe("deep\n");
    await provider.destroy(box);
    expect(existsSync(box.path)).toBe(false);
  });

  it("an aborted request creates nothing", async () => {
    const { provider, spec, root } = await setup();
    const c = new AbortController();
    c.abort();
    await expect(provider.create(spec("job-abort"), c.signal)).rejects.toThrow();
    expect(existsSync(root)).toBe(false);
  });
});

describe("git output parsers", () => {
  it("parse name-status and numstat, including renames and binaries", () => {
    expect(
      parseNameStatus("M\0a.txt\0R087\0old.txt\0new.txt\0A\0b.bin\0D\0c.txt\0C100\0x\0y\0"),
    ).toEqual([
      { path: "a.txt", status: "modified" },
      { path: "new.txt", status: "renamed", from: "old.txt" },
      { path: "b.bin", status: "added" },
      { path: "c.txt", status: "deleted" },
      { path: "y", status: "added" },
    ]);
    const counts = parseNumstat("3\t1\ta.txt\0" + "2\t2\t\0old.txt\0new.txt\0" + "-\t-\tb.bin\0");
    expect(Object.fromEntries(counts)).toEqual({
      "a.txt": { additions: 3, deletions: 1 },
      "new.txt": { additions: 2, deletions: 2 },
      "b.bin": { additions: null, deletions: null },
    });
  });
});

describe("pack-swe", () => {
  it("contributes the worktree provider and engineering vocabulary", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const audit = new AuditLog({ internalDir: t.dir, workspaceId: "w" });
    const host = new PackHost({
      workspaceId: "w",
      catalog: new PackCatalog([createSwePack()]),
      audit,
    });
    await host.enable("swe");
    const provider = host.contribution(sandboxProviderPoint, "swe.git-worktree")?.value;
    expect(provider).toBeInstanceOf(WorktreeSandboxProvider);
    expect(provider?.label).toBe("Git worktree");
    expect(host.label("work_item")).toBe("Ticket");
    expect(host.label("sandbox", { plural: true })).toBe("Worktrees");
    expect(host.label("person")).toBe("Person");
    await host.close();
  });
});
