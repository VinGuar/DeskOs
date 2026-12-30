import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AuditLog,
  type ContextSubject,
  contextProviderPoint,
  PackCatalog,
  PackHost,
  runProcess,
  workItemSchema,
} from "@deskos/core";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { parseStatus } from "./git-context.ts";
import { checkedOutBranch, createSwePack, GitContextProvider } from "./index.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const signal = new AbortController().signal;
// Hermetic: see worktree-provider.test.ts.
const emptyConfig = path.join(mkdtempSync(path.join(os.tmpdir(), "deskos-gitcfg-")), "gitconfig");
writeFileSync(emptyConfig, "");
const AT = "2026-12-30T09:00:00+00:00";
const env = {
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_AUTHOR_DATE: AT,
  GIT_COMMITTER_DATE: AT,
};

async function git(args: string[], cwd: string): Promise<string> {
  const r = await runProcess("git", args, { cwd, env: { ...process.env, ...env } });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function temp(): string {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

/** A workspace folder that is a repository, with one commit on `main`. */
async function setup() {
  const folder = path.join(temp(), "work space");
  mkdirSync(folder);
  await git(["init", "-q", "-b", "main"], folder);
  const write = (name: string, text = name) => {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    writeFileSync(path.join(folder, name), text);
  };
  const commit = async (message: string) => {
    await git(["add", "-A"], folder);
    await git(["commit", "-q", "--allow-empty", "-m", message], folder);
    return (await git(["rev-parse", "HEAD"], folder)).slice(0, 7);
  };
  write("readme.md");
  const first = await commit("first");
  return { folder, write, commit, first, provider: new GitContextProvider({ folder, env }) };
}

function subject(title: string, fields: Record<string, unknown> = {}, body = ""): ContextSubject {
  const item = workItemSchema.parse({
    id: "w1",
    type: "work-item",
    title,
    created_at: AT,
    updated_at: AT,
    ...fields,
  });
  return { id: "w1", title, status: item.status, path: "Work/w1.md", item, body };
}

describe("what the repository says about a work item", () => {
  it("gives its branch, the last commit, and what is uncommitted when it is checked out", async () => {
    const s = await setup();
    await git(["checkout", "-q", "-b", "fix/login-timeout"], s.folder);
    s.write("login.ts");
    s.write("old name.ts", "a file that keeps what it says\n");
    const sha = await s.commit("Wait longer\n\nThe body stays out.");
    await git(["mv", "old name.ts", "new name.ts"], s.folder);
    s.write("login.ts", "changed");
    s.write("notes/a b.txt");

    const facts = await s.provider.collect(
      subject("Fix the login", {}, "On `fix/login-timeout`."),
      signal,
    );
    expect(facts.slice(0, 2)).toEqual([
      { label: "Branch", value: "fix/login-timeout (checked out)" },
      {
        label: "Last commit",
        value: `Wait longer (${sha})`,
        observed_at: expect.any(String),
        activity: "item",
      },
    ]);
    expect(Date.parse(facts[1]?.observed_at as string)).toBe(Date.parse(AT));
    expect(facts[2]?.label).toBe("Uncommitted changes");
    expect(facts[2]?.next).toBe("Commit the uncommitted changes, or put them aside");
    expect(facts[2]?.value).toBe("3 files: login.ts, new name.ts, notes/");
    expect(facts).toHaveLength(3);
  });

  it("says nothing of the checkout when the item's branch is another one", async () => {
    const s = await setup();
    await git(["branch", "ABC-12-login"], s.folder);
    s.write("else.txt");
    const facts = await s.provider.collect(
      subject("ABC-12 Fix the login", { status: "in_progress" }),
      signal,
    );
    expect(facts.map((f) => [f.label, f.value])).toEqual([
      ["Branch", "ABC-12-login"],
      ["Last commit", `first (${s.first})`],
    ]);
  });

  it("finds branches by name, ticket key, and issue number, and no near ones", async () => {
    const s = await setup();
    for (const b of [
      "feature/abc-12",
      "ABC-123-other",
      "XABC-12",
      "12-from-issue",
      "gh-12",
      "112-no",
      "v1.12",
      "team/login",
      "team/login-2",
      "login",
      "dev",
    ])
      await git(["branch", b], s.folder);
    const named = async (it: ContextSubject) =>
      (await s.provider.collect(it, signal))
        .filter((f) => f.label === "Branch")
        .map((f) => f.value)
        .sort();

    expect(await named(subject("Login", { source_ref: "ABC-12" }))).toEqual(["feature/abc-12"]);
    expect(
      await named(subject("Login", { links: ["https://github.com/acme/app/issues/12"] })),
    ).toEqual(["12-from-issue", "gh-12"]);
    expect(await named(subject("Login", {}, "See team/login."))).toEqual(["team/login"]);
    expect(await named(subject("Login", {}, "See x/team/login/y and team/login-2b"))).toEqual([]);
    // Plain words, shared branches, and tickets the text only mentions.
    expect(await named(subject("The login", {}, "login on dev or main, like ABC-12"))).toEqual([]);
    expect(await named(subject("Login", {}, "like https://github.com/acme/app/issues/12"))).toEqual(
      [],
    );
  });

  it("names what is checked out for an item in progress without a branch", async () => {
    const s = await setup();
    s.write("draft.txt");
    const values = async (status: string) =>
      (await s.provider.collect(subject("Something", { status }), signal)).map((f) => [
        f.label,
        f.value,
      ]);
    expect(await values("open")).toEqual([]);
    // Whose changes these are nobody knows, so nothing is asked of the owner.
    const all = await s.provider.collect(subject("Something", { status: "in_progress" }), signal);
    expect(all.map((f) => [f.activity, f.next])).toEqual([
      [undefined, undefined],
      ["workspace", undefined],
      [undefined, undefined],
    ]);
    expect(await values("in_progress")).toEqual([
      ["Checked out now", "main (checked out)"],
      ["Last commit", `first (${s.first})`],
      ["Uncommitted changes", "1 file: draft.txt"],
    ]);
    rmSync(path.join(s.folder, "draft.txt"));
    await git(["checkout", "-q", "--detach"], s.folder);
    expect(await values("in_progress")).toEqual([
      ["Checked out now", `no branch, at ${s.first} (checked out)`],
    ]);
  });

  it("leaves out what DeskOS writes itself, but not the owner's own files", async () => {
    const s = await setup();
    s.write(".deskos/jobs/1.json");
    s.write("Context/snapshot.md");
    const files = async () =>
      (await s.provider.collect(subject("Something", { status: "in_progress" }), signal)).find(
        (f) => f.label === "Uncommitted changes",
      )?.value;
    expect(await files()).toBeUndefined();
    s.write("Context/Session.cs");
    expect(await files()).toMatch(/^1 file: Context\//);
  });

  it("names only so many files", async () => {
    const s = await setup();
    for (let i = 0; i < 11; i++) s.write(`f${i}.txt`);
    const facts = await s.provider.collect(subject("X", { status: "in_progress" }), signal);
    expect(facts.at(-1)?.value).toMatch(/^11 files: .*, and 3 more$/);
  });

  it("does not look at a folder without a repository of its own", async () => {
    const outside = await setup();
    const inside = path.join(outside.folder, "vault");
    mkdirSync(inside);
    for (const folder of [temp(), inside]) {
      const provider = new GitContextProvider({ folder, env });
      expect(await provider.collect(subject("X", { status: "in_progress" }), signal)).toEqual([]);
    }
  });

  it("says a new repository's branch before the first commit", async () => {
    const folder = temp();
    await git(["init", "-q", "-b", "ABC-1-start"], folder);
    const provider = new GitContextProvider({ folder, env });
    expect(await provider.collect(subject("ABC-1 Start"), signal)).toEqual([
      { label: "Branch", value: "ABC-1-start (checked out)" },
    ]);
  });

  it("fails when git does, so what it said before is kept", async () => {
    const s = await setup();
    writeFileSync(path.join(s.folder, ".git", "index"), "broken");
    await expect(s.provider.collect(subject("X"), signal)).rejects.toThrow(/status/);
    const missing = new GitContextProvider({ folder: s.folder, git: "no-such-git-here" });
    await expect(missing.collect(subject("X"), signal)).rejects.toThrow(/could not start/);
  });

  it("tells of edits, commits, and nothing else", async () => {
    const s = await setup();
    const provider = new GitContextProvider({ folder: s.folder, env, pollMs: 20 });
    let calls = 0;
    const stop = provider.watch(() => calls++);
    cleanups.push(stop);
    const quiet = () => new Promise((r) => setTimeout(r, 500));
    await quiet();
    expect(calls).toBe(0);
    s.write("new.txt");
    await expect.poll(() => calls, { timeout: 10_000 }).toBeGreaterThan(0);
    await quiet();
    const seen = calls;
    await git(["branch", "another"], s.folder);
    await expect.poll(() => calls, { timeout: 10_000 }).toBeGreaterThan(seen);
    stop();
    await quiet();
    const after = calls;
    s.write("later.txt");
    await quiet();
    expect(calls).toBe(after);
  });
});

describe("the pack", () => {
  it("contributes the provider for the workspace's folder, and none without one", async () => {
    const s = await setup();
    const internalDir = path.join(temp(), ".deskos");
    const host = (folder?: string) => {
      const h = new PackHost({
        workspaceId: "ws",
        catalog: new PackCatalog([createSwePack({ env })]),
        audit: new AuditLog({ internalDir, workspaceId: "ws" }),
        ...(folder === undefined ? {} : { folder }),
      });
      cleanups.push(() => h.close());
      return h;
    };
    const one = host(s.folder);
    await one.enable("swe");
    const [given] = one.contributions(contextProviderPoint);
    expect(given?.id).toBe("swe.repository");
    expect(
      (await given?.value.collect(subject("X", { status: "in_progress" }), signal))?.[0],
    ).toEqual({ label: "Checked out now", value: "main (checked out)" });

    const none = host();
    await none.enable("swe");
    expect(none.contributions(contextProviderPoint)).toEqual([]);
  });
});

describe("parseStatus", () => {
  it("reads every kind of entry", () => {
    const h = "0".repeat(40);
    const out = [
      `# branch.oid ${h}`,
      "# branch.head topic",
      "# branch.upstream origin/topic",
      "# branch.ab +2 -1",
      `1 .M N... 100644 100644 100644 ${h} ${h} a file.txt`,
      `2 R. N... 100644 100644 100644 ${h} ${h} R100 to.txt`,
      "? from.txt",
      `u UU N... 100644 100644 100644 100644 ${h} ${h} ${h} both sides.txt`,
      "? new.txt",
      "",
    ].join("\0");
    expect(parseStatus(out)).toEqual({
      branch: "topic",
      sha: h,
      ahead: 2,
      behind: 1,
      files: ["a file.txt", "to.txt", "both sides.txt", "new.txt"],
    });
  });
});

describe("checkedOutBranch", () => {
  it("names the branch, also in a folder below and before the first commit", async () => {
    const s = await setup();
    await git(["switch", "-q", "-c", "topic/one"], s.folder);
    const below = path.join(s.folder, "a b");
    mkdirSync(below);
    expect(await checkedOutBranch(below, s.folder, { env })).toBe("topic/one");
    const fresh = temp();
    await git(["init", "-q", "-b", "start"], fresh);
    expect(await checkedOutBranch(fresh, fresh, { env })).toBe("start");
  });

  it("is null without a branch, a repository of the workspace's own, or git", async () => {
    const s = await setup();
    const below = path.join(s.folder, "below");
    mkdirSync(below);
    expect(await checkedOutBranch(below, below, { env })).toBeNull();
    expect(await checkedOutBranch(s.folder, s.folder, { git: "no-such-git-here" })).toBeNull();
    await git(["checkout", "-q", "--detach"], s.folder);
    expect(await checkedOutBranch(s.folder, s.folder, { env })).toBeNull();
    const plain = temp();
    expect(await checkedOutBranch(plain, plain, { env })).toBeNull();
  });
});
