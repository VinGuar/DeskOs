import { describe, expect, it } from "vitest";
import { type Endpoint, endpoints, isBranchName } from "./endpoints.ts";

// Hand-written from GitHub's documented response schemas, not recorded.
const at = "2026-01-02T03:04:05Z";
const user = { login: "octo", id: 1, type: "User" };
const sha = "a".repeat(40);
const end = { ref: "main", sha, label: "octo:main", repo: null };
const pull = {
  id: 10,
  number: 3,
  state: "open",
  title: "Fix login",
  body: null,
  html_url: "https://example.test/pull/3",
  user: null,
  created_at: at,
  updated_at: at,
  closed_at: null,
  merged_at: null,
  requested_reviewers: [user],
  requested_teams: [{ id: 5, slug: "core", name: "Core" }],
  head: { ...end, label: null },
  base: end,
};
const issue = {
  id: 20,
  number: 4,
  state: "closed",
  state_reason: "completed",
  title: "Crash",
  body: "Steps",
  html_url: "https://example.test/issues/4",
  user,
  labels: ["bug", { id: 1, name: "p1" }],
  created_at: at,
  updated_at: at,
  closed_at: at,
};
const commit = {
  sha,
  html_url: "https://example.test/commit",
  commit: {
    message: "Fix login",
    author: { name: "Octo", email: "octo@example.test", date: at },
    committer: null,
  },
  author: user,
};
const run = {
  id: 30,
  name: "build",
  display_title: "Fix login",
  head_branch: null,
  head_sha: sha,
  run_number: 8,
  event: "push",
  status: "completed",
  conclusion: "a value added later",
  html_url: "https://example.test/runs/30",
  created_at: at,
  updated_at: at,
};

const url = (e: Endpoint<unknown>) => `${e.path}?${new URLSearchParams(e.query)}`;

describe("endpoints", () => {
  it("build the documented requests", () => {
    const since = Date.UTC(2026, 0, 2, 3, 4, 5, 999);
    expect([
      url(endpoints.repository("octo/app.js")),
      url(endpoints.pulls("octo_corp/app", { state: "all", sort: "updated" })),
      url(endpoints.reviews("octo/app", 3)),
      url(endpoints.issues("octo/app", { state: "all", since })),
      url(endpoints.commits("octo/app", { since })),
      url(endpoints.workflowRuns("octo/app", { headSha: sha })),
      url(endpoints.combinedStatus("octo/app", sha)),
      url(endpoints.deployments("octo/app")),
      url(endpoints.deploymentStatuses("octo/app", 9)),
    ]).toEqual([
      "/repos/octo/app.js?",
      "/repos/octo_corp/app/pulls?state=all&sort=updated&direction=desc&per_page=100",
      "/repos/octo/app/pulls/3/reviews?per_page=100",
      "/repos/octo/app/issues?state=all&sort=updated&direction=asc&per_page=100&since=2026-01-02T03%3A04%3A05Z",
      "/repos/octo/app/commits?per_page=100&since=2026-01-02T03%3A04%3A05Z",
      `/repos/octo/app/actions/runs?exclude_pull_requests=true&per_page=100&head_sha=${sha}`,
      `/repos/octo/app/commits/${sha}/status?per_page=100`,
      "/repos/octo/app/deployments?per_page=100",
      "/repos/octo/app/deployments/9/statuses?per_page=100",
    ]);
  });

  it("refuse values that could change the path", () => {
    for (const repo of [
      "app",
      "octo/..",
      "octo/.",
      "octo/a/b",
      "../user",
      "octo/a?b",
      "octo/",
      "",
    ]) {
      expect(() => endpoints.pulls(repo)).toThrow(/owner\/name/);
    }
    for (const ref of ["main", "..", sha.slice(1), `${sha}/..`]) {
      expect(() => endpoints.combinedStatus("octo/app", ref)).toThrow(/commit id/);
      expect(() => endpoints.workflowRuns("octo/app", { headSha: ref })).toThrow(/commit id/);
    }
    for (const n of [0, -1, 1.5, Number.NaN]) {
      expect(() => endpoints.reviews("octo/app", n)).toThrow(/number/);
      expect(() => endpoints.deploymentStatuses("octo/app", n)).toThrow(/number/);
    }
  });
});

describe("response schemas", () => {
  it("read pull requests, with a deleted author and fork", () => {
    const [parsed] = endpoints.pulls("octo/app").schema.parse([pull]);
    expect(parsed).toMatchObject({
      number: 3,
      user: null,
      draft: false,
      requested_reviewers: [{ login: "octo", id: 1 }],
      requested_teams: [{ slug: "core", name: "Core" }],
      head: { sha, label: null },
    });
    expect(parsed?.base).not.toHaveProperty("repo");
  });

  it("read reviews, submitted or pending", () => {
    const review = { id: 1, user, body: "", state: "PENDING", html_url: "", commit_id: null };
    const schema = endpoints.reviews("octo/app", 3).schema;
    expect(schema.parse([review, { ...review, submitted_at: at }])).toEqual([
      { ...review, user: { login: "octo", id: 1 } },
      { ...review, user: { login: "octo", id: 1 }, submitted_at: at },
    ]);
  });

  it("read issues and tell pull requests apart", () => {
    const schema = endpoints.issues("octo/app").schema;
    const [plain, fromPull] = schema.parse([issue, { ...issue, pull_request: { url: "x" } }]);
    expect(plain?.labels).toEqual(["bug", { name: "p1" }]);
    expect(plain?.pull_request).toBeUndefined();
    expect(fromPull?.pull_request).toBeDefined();
  });

  it("read commits without keeping email addresses", () => {
    const schema = endpoints.commits("octo/app").schema;
    const parsed = schema.parse([commit, { ...commit, author: null }, { ...commit, author: {} }]);
    expect(parsed.map((c) => c.author)).toEqual([{ login: "octo", id: 1 }, null, null]);
    expect(parsed[0]?.commit.author).toEqual({ name: "Octo", date: at });
    expect(JSON.stringify(parsed)).not.toContain("octo@");
  });

  it("read checks: workflow runs and statuses", () => {
    expect(
      endpoints.workflowRuns("octo/app").schema.parse({ total_count: 1, workflow_runs: [run] }),
    ).toEqual([run]);
    const status = {
      id: 1,
      state: "success",
      context: "ci/outside",
      description: null,
      target_url: null,
      updated_at: at,
    };
    const combined = { state: "success", sha, total_count: 1, statuses: [status] };
    expect(endpoints.combinedStatus("octo/app", sha).schema.parse(combined)).toEqual(combined);
  });

  it("read the repository, deployments, and their statuses", () => {
    const repo = {
      id: 7,
      full_name: "octo/app",
      private: true,
      html_url: "https://example.test/octo/app",
      default_branch: "main",
    };
    expect(endpoints.repository("octo/app").schema.parse({ ...repo, forks: 2 })).toEqual(repo);
    const deployment = {
      id: 9,
      sha,
      ref: "main",
      task: "deploy",
      environment: "production",
      description: null,
      creator: null,
      created_at: at,
      updated_at: at,
    };
    expect(endpoints.deployments("octo/app").schema.parse([deployment])).toEqual([deployment]);
    const status = { id: 1, state: "in_progress", description: "", created_at: at, updated_at: at };
    expect(endpoints.deploymentStatuses("octo/app", 9).schema.parse([status])).toEqual([
      { ...status, environment: "", environment_url: "", log_url: "" },
    ]);
  });

  it("refuse a retyped or missing field", () => {
    const schema = endpoints.pulls("octo/app").schema;
    const { title: _, ...untitled } = pull;
    expect(schema.safeParse([untitled]).success).toBe(false);
    expect(schema.safeParse([{ ...pull, updated_at: "yesterday" }]).success).toBe(false);
    expect(schema.safeParse({ pulls: [pull] }).success).toBe(false);
  });
});

describe("branch names", () => {
  it.each(["main", "deskos/job-1", "feature/a.b", "fix_#12", "v1.0+x"])("takes %s", (name) => {
    expect(isBranchName(name)).toBe(true);
  });

  it.each([
    "",
    "/a",
    "a/",
    "a//b",
    ".a",
    "a/.b",
    "a..b",
    "a.",
    "a.lock",
    "a.lock/b",
    "-a",
    "a b",
    "a:b",
    "a%2fb",
    "a?b",
    "a".repeat(201),
  ])("refuses %j", (name) => {
    expect(isBranchName(name)).toBe(false);
    expect(() => endpoints.branchHead("octo/app", name)).toThrow(/not a branch name/);
  });

  it("encodes a name for the path", () => {
    expect(endpoints.branchHead("octo/app", "fix/#12").path).toBe(
      "/repos/octo/app/git/ref/heads/fix/%2312",
    );
  });
});
