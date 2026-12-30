import { z } from "zod";

/**
 * The parts of GitHub's responses DeskOS reads. Unknown fields are dropped, a
 * missing or retyped one fails the parse. States and kinds stay plain strings:
 * GitHub adds values without a new API version. All text is untrusted content
 * (SPEC 9.4). Field shapes: DECISIONS.md "Verified external facts".
 */
const id = z.number().int().positive();
const instant = z.iso.datetime({ offset: true });

export const userSchema = z.object({ login: z.string().min(1), id });
export type User = z.output<typeof userSchema>;

/** Null for a deleted account. */
const person = userSchema.nullable();

export const repositorySchema = z.object({
  id,
  full_name: z.string().min(1),
  private: z.boolean(),
  html_url: z.string(),
  default_branch: z.string(),
});
export type Repository = z.output<typeof repositorySchema>;

/** `label` can be null in practice when the source fork was deleted. */
const pullEnd = z.object({ ref: z.string(), sha: z.string(), label: z.string().nullish() });

export const pullRequestSchema = z.object({
  id,
  number: id,
  state: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  html_url: z.string(),
  user: person,
  draft: z.boolean().default(false),
  created_at: instant,
  updated_at: instant,
  closed_at: instant.nullable(),
  merged_at: instant.nullable(),
  assignees: z.array(userSchema).nullish(),
  requested_reviewers: z.array(userSchema).nullish(),
  requested_teams: z.array(z.object({ slug: z.string(), name: z.string() })).nullish(),
  head: pullEnd,
  base: pullEnd,
});
export type PullRequest = z.output<typeof pullRequestSchema>;

export const reviewSchema = z.object({
  id,
  user: person,
  body: z.string(),
  state: z.string(),
  html_url: z.string(),
  /** Missing on a review that is still pending. */
  submitted_at: instant.optional(),
  commit_id: z.string().nullable(),
});
export type Review = z.output<typeof reviewSchema>;

export const issueSchema = z.object({
  id,
  number: id,
  state: z.string(),
  state_reason: z.string().nullish(),
  title: z.string(),
  body: z.string().nullish(),
  html_url: z.string(),
  user: person,
  assignees: z.array(userSchema).nullish(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string().nullish() })])),
  created_at: instant,
  updated_at: instant,
  closed_at: instant.nullable(),
  /** Present when this "issue" is really a pull request. */
  pull_request: z.object({}).optional(),
});
export type Issue = z.output<typeof issueSchema>;

/** Email addresses are left out on purpose: nothing here needs them. */
const gitPerson = z.object({ name: z.string().optional(), date: instant.optional() }).nullable();

export const commitSchema = z.object({
  sha: z.string().min(1),
  html_url: z.string(),
  commit: z.object({ message: z.string(), author: gitPerson, committer: gitPerson }),
  /** The matching account. GitHub sends null or an empty object when there is none. */
  author: z.union([userSchema, z.strictObject({}).transform(() => null), z.null()]),
});
export type Commit = z.output<typeof commitSchema>;

export const workflowRunSchema = z.object({
  id,
  name: z.string().nullish(),
  display_title: z.string(),
  head_branch: z.string().nullable(),
  head_sha: z.string(),
  run_number: z.number().int(),
  run_attempt: z.number().int().optional(),
  event: z.string(),
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  html_url: z.string(),
  created_at: instant,
  updated_at: instant,
});
export type WorkflowRun = z.output<typeof workflowRunSchema>;

export const combinedStatusSchema = z.object({
  /** `pending` also when there are no statuses at all: check `total_count`. */
  state: z.string(),
  sha: z.string(),
  total_count: z.number().int(),
  statuses: z.array(
    z.object({
      id,
      state: z.string(),
      context: z.string(),
      description: z.string().nullable(),
      target_url: z.string().nullable(),
      updated_at: instant,
    }),
  ),
});
export type CombinedStatus = z.output<typeof combinedStatusSchema>;

/** The answer to a new comment. */
export const createdCommentSchema = z.object({ id, html_url: z.string() });
export type CreatedComment = z.output<typeof createdCommentSchema>;

/** The answer to a new pull request. */
export const createdPullSchema = z.object({ number: id, html_url: z.string() });
export type CreatedPull = z.output<typeof createdPullSchema>;

/** GraphQL allows null in any list. */
const nodes = <T extends z.ZodType>(node: T) =>
  z
    .array(node.nullable())
    .nullable()
    .transform((all) => (all ?? []).filter((n) => n !== null));

const reviewThreadSchema = z.object({
  isResolved: z.boolean(),
  /** The code under it changed since. */
  isOutdated: z.boolean(),
  path: z.string(),
  /** Null when outdated, or when the comment is on the whole file. */
  line: z.number().int().nullable(),
  comments: z.object({
    totalCount: z.number().int(),
    nodes: nodes(
      z.object({
        /** Null for a deleted account. */
        author: z.object({ login: z.string().min(1) }).nullable(),
        body: z.string(),
        /** `PENDING` for a draft only its author sees. */
        state: z.string(),
        url: z.string(),
        createdAt: instant,
      }),
    ),
  }),
});
export type ReviewThread = z.output<typeof reviewThreadSchema>;

const reviewThreadsSchema = z.object({
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
  nodes: nodes(reviewThreadSchema),
});
export type ReviewThreads = z.output<typeof reviewThreadsSchema>;

/** Null data comes with errors, which the client looks at first. */
export const openReviewThreadsSchema = z.object({
  repository: z.object({
    open: z.object({
      nodes: nodes(
        z.object({
          number: id,
          url: z.string(),
          /** Null for a deleted account. */
          author: z.object({ login: z.string().min(1) }).nullish(),
          reviewThreads: reviewThreadsSchema,
        }),
      ),
    }),
    closed: z.object({ nodes: nodes(z.object({ number: id })) }),
  }),
});
export type OpenReviewThreads = z.output<typeof openReviewThreadsSchema>;

export const moreReviewThreadsSchema = z.object({
  repository: z.object({ pullRequest: z.object({ reviewThreads: reviewThreadsSchema }) }),
});
export type MoreReviewThreads = z.output<typeof moreReviewThreadsSchema>;

/** What a branch points at. */
export const branchHeadSchema = z.object({ object: z.object({ sha: z.string() }) });
export type BranchHead = z.output<typeof branchHeadSchema>;

export const deploymentSchema = z.object({
  id,
  sha: z.string(),
  ref: z.string(),
  task: z.string(),
  environment: z.string(),
  description: z.string().nullable(),
  creator: person,
  created_at: instant,
  updated_at: instant,
});
export type Deployment = z.output<typeof deploymentSchema>;

export const deploymentStatusSchema = z.object({
  id,
  state: z.string(),
  description: z.string(),
  environment: z.string().default(""),
  environment_url: z.string().default(""),
  log_url: z.string().default(""),
  created_at: instant,
  updated_at: instant,
});
export type DeploymentStatus = z.output<typeof deploymentStatusSchema>;
