import { z } from "zod";
import {
  type BranchHead,
  branchHeadSchema,
  type CombinedStatus,
  type Commit,
  type CreatedComment,
  type CreatedPull,
  combinedStatusSchema,
  commitSchema,
  createdCommentSchema,
  createdPullSchema,
  type Deployment,
  type DeploymentStatus,
  deploymentSchema,
  deploymentStatusSchema,
  type Issue,
  issueSchema,
  type MoreReviewThreads,
  moreReviewThreadsSchema,
  type OpenReviewThreads,
  openReviewThreadsSchema,
  type PullRequest,
  pullRequestSchema,
  type Repository,
  type Review,
  repositorySchema,
  reviewSchema,
  type User,
  userSchema,
  type WorkflowRun,
  workflowRunSchema,
} from "./schemas.ts";

/** One GET: where it goes and what comes back. For writing, see `Write`. */
export interface Endpoint<T> {
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly schema: z.ZodType<T>;
}

/** One POST: what is sent where. Only a client made with `writes` takes it. */
export interface Write<T> {
  readonly path: string;
  readonly body: Readonly<Record<string, unknown>>;
  /** The status that says it was done. */
  readonly created: number;
  /** Likely reasons when GitHub does not accept the content. */
  readonly refused?: string;
  readonly schema: z.ZodType<T>;
}

/**
 * One GraphQL query, for what REST does not say. It is a POST, but it only
 * reads: the client takes no other kind of document.
 */
export interface Query<T> {
  /** For messages. */
  readonly label: string;
  readonly document: string;
  readonly variables: Readonly<Record<string, string | number>>;
  readonly schema: z.ZodType<T>;
}

/** GitHub's maximum page size. */
const PER_PAGE = "100";
// Managed accounts have an underscore in their login.
const REPO = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Stricter than Git: no part starts with a dot, and only characters that are safe to show and send. */
const BRANCH = /^(?!-)(?:[\w+@#=,-][\w.+@#=,-]*\/)*[\w+@#=,-][\w.+@#=,-]*$/;

type StateFilter = "open" | "closed" | "all";

export const endpoints = {
  viewer(): Endpoint<User> {
    return { path: "/user", query: {}, schema: userSchema };
  },

  repository(repo: string): Endpoint<Repository> {
    return { path: repoPath(repo), query: {}, schema: repositorySchema };
  },

  /** No `since` filter exists here: sort by `updated`, newest first, and stop at a known time. */
  pulls(
    repo: string,
    opts: { state?: StateFilter; sort?: "created" | "updated"; perPage?: number } = {},
  ): Endpoint<PullRequest[]> {
    return {
      path: `${repoPath(repo)}/pulls`,
      query: {
        state: opts.state ?? "open",
        sort: opts.sort ?? "created",
        direction: "desc",
        per_page: pageSize(opts.perPage),
      },
      schema: z.array(pullRequestSchema),
    };
  },

  /** Oldest first. */
  reviews(repo: string, pull: number): Endpoint<Review[]> {
    return {
      path: `${repoPath(repo)}/pulls/${positive(pull)}/reviews`,
      query: { per_page: PER_PAGE },
      schema: z.array(reviewSchema),
    };
  },

  /** Also returns pull requests, marked by `pull_request`. `since` is by update time. */
  issues(repo: string, opts: { state?: StateFilter; since?: number } = {}): Endpoint<Issue[]> {
    return {
      path: `${repoPath(repo)}/issues`,
      query: {
        state: opts.state ?? "open",
        sort: "updated",
        direction: "asc",
        per_page: PER_PAGE,
        ...since(opts.since),
      },
      schema: z.array(issueSchema),
    };
  },

  /** Where a branch is now. */
  branchHead(repo: string, name: string): Endpoint<BranchHead> {
    const parts = branch(name).split("/").map(encodeURIComponent);
    return {
      path: `${repoPath(repo)}/git/ref/heads/${parts.join("/")}`,
      query: {},
      schema: branchHeadSchema,
    };
  },

  /** Newest first, on the default branch. */
  commits(repo: string, opts: { since?: number } = {}): Endpoint<Commit[]> {
    return {
      path: `${repoPath(repo)}/commits`,
      query: { per_page: PER_PAGE, ...since(opts.since) },
      schema: z.array(commitSchema),
    };
  },

  /**
   * GitHub Actions runs. The check runs endpoint is not open to fine-grained
   * tokens, so checks are these runs plus `combinedStatus` (DECISIONS.md).
   */
  workflowRuns(repo: string, opts: { headSha?: string } = {}): Endpoint<WorkflowRun[]> {
    return {
      path: `${repoPath(repo)}/actions/runs`,
      query: {
        exclude_pull_requests: "true",
        per_page: PER_PAGE,
        ...(opts.headSha === undefined ? {} : { head_sha: sha(opts.headSha) }),
      },
      schema: z
        .object({ workflow_runs: z.array(workflowRunSchema) })
        .transform((r) => r.workflow_runs),
    };
  },

  /** Statuses set by outside services on one commit. */
  combinedStatus(repo: string, headSha: string): Endpoint<CombinedStatus> {
    return {
      path: `${repoPath(repo)}/commits/${sha(headSha)}/status`,
      query: { per_page: PER_PAGE },
      schema: combinedStatusSchema,
    };
  },

  /** Newest first. */
  deployments(repo: string, opts: { perPage?: number } = {}): Endpoint<Deployment[]> {
    return {
      path: `${repoPath(repo)}/deployments`,
      query: { per_page: pageSize(opts.perPage) },
      schema: z.array(deploymentSchema),
    };
  },

  deploymentStatuses(repo: string, deployment: number): Endpoint<DeploymentStatus[]> {
    return {
      path: `${repoPath(repo)}/deployments/${positive(deployment)}/statuses`,
      query: { per_page: PER_PAGE },
      schema: z.array(deploymentStatusSchema),
    };
  },
};

const THREADS = `{
  pageInfo { hasNextPage endCursor }
  nodes {
    isResolved isOutdated path line
    comments(first: 10) {
      totalCount
      nodes { author { login } body state url createdAt }
    }
  }
}`;

/** Values only ever go in as variables, never into the document. */
export const queries = {
  /**
   * The review threads of the open pull requests updated last, and which were
   * closed last. Costs about 10 of the 5,000 points an hour: one for every 100
   * lists asked for (20 of threads, 20 times 50 of comments).
   */
  openReviewThreads(repo: string): Query<OpenReviewThreads> {
    return {
      label: `the review comments of ${repo}`,
      document: `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    open: pullRequests(states: [OPEN], first: 20, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { number url author { login } reviewThreads(first: 50) ${THREADS} }
    }
    closed: pullRequests(states: [CLOSED, MERGED], first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { number }
    }
  }
}`,
      variables: ownerAndName(repo),
      schema: openReviewThreadsSchema,
    };
  },

  /** The next ones of one pull request. */
  moreReviewThreads(repo: string, pull: number, after: string): Query<MoreReviewThreads> {
    return {
      label: `the review comments of ${repo}#${positive(pull)}`,
      document: `query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { reviewThreads(first: 100, after: $after) ${THREADS} }
  }
}`,
      variables: { ...ownerAndName(repo), number: pull, after },
      schema: moreReviewThreadsSchema,
    };
  },
};

export const writes = {
  /** A comment in the conversation of an issue or a pull request: GitHub numbers them together. */
  comment(repo: string, number: number, text: string): Write<CreatedComment> {
    return {
      path: `${repoPath(repo)}/issues/${positive(number)}/comments`,
      body: { body: text },
      created: 201,
      schema: createdCommentSchema,
    };
  },

  /** A pull request between two branches of the same repository. */
  pull(
    repo: string,
    pull: { title: string; text: string; head: string; base: string },
  ): Write<CreatedPull> {
    return {
      path: `${repoPath(repo)}/pulls`,
      body: {
        title: pull.title,
        body: pull.text,
        head: branch(pull.head),
        base: branch(pull.base),
      },
      created: 201,
      schema: createdPullSchema,
      refused:
        "the branch may already have an open pull request, have nothing new, or the target branch may not exist",
    };
  },
};

/** Values that end up in a path are checked, so none can point the request somewhere else. */
function repoPath(repo: string): string {
  if (!REPO.test(repo)) throw new Error(`not an owner/name pair: ${JSON.stringify(repo)}`);
  return `/repos/${repo}`;
}

function ownerAndName(repo: string): { owner: string; name: string } {
  const [, , owner = "", name = ""] = repoPath(repo).split("/");
  return { owner, name };
}

export function isCommitId(value: string): boolean {
  return SHA.test(value);
}

export function isBranchName(value: string): boolean {
  return (
    value.length <= 200 &&
    BRANCH.test(value) &&
    !value.includes("..") &&
    !value.endsWith(".") &&
    !value.split("/").some((part) => part.endsWith(".lock"))
  );
}

function branch(value: string): string {
  if (!isBranchName(value)) throw new Error(`not a branch name: ${JSON.stringify(value)}`);
  return value;
}

function sha(value: string): string {
  if (!isCommitId(value)) throw new Error(`not a full commit id: ${JSON.stringify(value)}`);
  return value;
}

function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`not a valid number: ${value}`);
  return value;
}

function pageSize(value: number | undefined): string {
  return value === undefined ? PER_PAGE : String(Math.min(positive(value), Number(PER_PAGE)));
}

/** GitHub documents whole seconds. Rounding down can repeat an item, never skip one. */
function since(ms: number | undefined): Record<string, string> {
  if (ms === undefined) return {};
  return { since: `${new Date(ms).toISOString().slice(0, 19)}Z` };
}
