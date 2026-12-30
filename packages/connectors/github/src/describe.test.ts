import { describe, expect, it } from "vitest";
import { describeGitHub } from "./describe.ts";

const at = "2026-12-29T10:00:00Z";
const of = (kind: string, data: object) => ({
  source_id: `${kind}:1`,
  kind,
  occurred_at: at,
  data: { repository: "acme/app", ...data },
});

describe("GitHub items for Ask", () => {
  it("a pull request: state, branches, reviewers, body, and a comment as reply", () => {
    const got = describeGitHub(
      of("pull_request", {
        number: 12,
        state: "open",
        draft: true,
        title: "Faster search",
        body: "Indexes once.",
        html_url: "https://github.com/acme/app/pull/12",
        user: { login: "sam", id: 1 },
        head: { ref: "search", sha: "a" },
        base: { ref: "main", sha: "b" },
        requested_reviewers: [{ login: "ana", id: 2 }],
        merged_at: null,
        updated_at: at,
      }),
    );
    expect(got).toEqual({
      kind: "item",
      title: "Pull request #12: Faster search",
      text: [
        "Repository: acme/app (GitHub)",
        "Pull request: #12",
        "State: open, draft",
        "Author: sam",
        "From: search",
        "Into: main",
        "Review asked of: ana",
        `Updated: ${at}`,
        "",
        "Indexes once.",
      ].join("\n"),
      link: "https://github.com/acme/app/pull/12",
      reply: { type: "comment", target: "acme/app#12" },
    });
  });

  it("an issue and a review answer on their number; a merged pull request says so", () => {
    expect(
      describeGitHub(
        of("issue", {
          number: 3,
          title: "Crash",
          state: "closed",
          labels: ["bug", { name: "p1" }],
        }),
      ),
    ).toMatchObject({ title: "Issue #3: Crash", reply: { target: "acme/app#3" } });
    expect(describeGitHub(of("issue", { number: 3, labels: ["bug"] }))?.text).toContain(
      "Labels: bug",
    );
    expect(
      describeGitHub(
        of("review", {
          pull_number: 12,
          user: { login: "ana" },
          state: "CHANGES_REQUESTED",
          body: "Split it",
        }),
      ),
    ).toMatchObject({
      title: "Review of pull request #12 by ana: changes requested",
      reply: { type: "comment", target: "acme/app#12" },
    });
    expect(
      describeGitHub(of("pull_request", { number: 1, state: "closed", merged_at: at }))?.text,
    ).toContain("State: merged");
  });

  it("unresolved review comments: where, who, what, and how many were left out", () => {
    const item = of("review.threads", {
      pull_number: 12,
      html_url: "https://github.com/acme/app/pull/12",
      complete: false,
      threads: [
        { path: "src/a.ts", line: 14, outdated: false, by: "kim", count: 3 },
        { path: "src/b.ts", line: null, outdated: true, by: null, count: 1 },
      ],
      comments: [
        { thread: 0, by: "kim", text: "Why twice?" },
        { thread: 0, by: "sam", text: "It retries" },
        { thread: 1, by: null, text: "Rename" },
      ],
    });
    expect(describeGitHub(item)).toEqual({
      kind: "item",
      title: "Unresolved review comments on pull request #12: at least 2",
      text: [
        "Repository: acme/app (GitHub)",
        "Pull request: #12",
        "Not resolved: at least 2",
        `Latest: ${at}`,
        "",
        "src/a.ts, line 14, by kim",
        "kim: Why twice?",
        "sam: It retries",
        "(1 more)",
        "",
        "src/b.ts (the code changed since), by someone",
        "someone: Rename",
      ].join("\n"),
      link: "https://github.com/acme/app/pull/12",
      reply: { type: "comment", target: "acme/app#12" },
    });
    const { comments: _, ...data } = item.data as unknown as Record<string, unknown>;
    const purged = describeGitHub({ ...item, data, purged_at: at })?.text;
    expect(purged).toContain("src/a.ts, line 14, by kim\n\nsrc/b.ts");
    expect(purged).toMatch(/deleted after the retention period/);
  });

  it("commits, checks, and deployments take no reply", () => {
    const commit = describeGitHub(
      of("commit", {
        sha: "abcdef1234567890",
        commit: { message: "Fix the parser\n\nDetails" },
        author: null,
      }),
    );
    expect(commit).toMatchObject({ title: "Commit abcdef1: Fix the parser" });
    expect(commit?.text).toContain("Fix the parser\n\nDetails");
    const status = describeGitHub(
      of("check.status", {
        sha: "abcdef1234567890",
        state: "failure",
        statuses: [{ context: "ci/test", state: "failure", description: "2 failed" }],
      }),
    );
    expect(status?.text).toContain("- ci/test: failure, 2 failed");
    const deployment = describeGitHub(
      of("deployment", {
        environment: "production",
        ref: "main",
        status: { state: "success", environment_url: "", log_url: "https://ci.example.com/1" },
      }),
    );
    expect(deployment).toMatchObject({
      title: "Deployment to production: success",
      link: "https://ci.example.com/1",
    });
    for (const got of [commit, status, deployment]) expect(got).not.toHaveProperty("reply");
  });

  it("nothing for what it does not know, or without a repository", () => {
    expect(describeGitHub(of("other", {}))).toBeNull();
    expect(describeGitHub({ source_id: "x", kind: "issue", data: { number: 1 } })).toBeNull();
  });
});
