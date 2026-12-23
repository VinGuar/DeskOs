import type { ActRequest } from "@deskos/core";
import { z } from "zod";
import { isBranchName, isCommitId } from "./endpoints.ts";
import { checkText, configured, refuse } from "./request.ts";

/**
 * Opens a pull request for a branch that is already on GitHub, in the same
 * repository. Target: `owner/name`. Params: `newPullSchema`.
 */
export const OPEN_PULL = "pull_request.open";

/** GitHub's limit as remembered: its pages do not state one. */
export const MAX_TITLE_CHARS = 256;

const newPullSchema = z
  .object({
    title: z.string(),
    /** The description, Markdown. May be empty. */
    text: z.string(),
    /** The branch with the changes. */
    head: z.string(),
    /** The full commit id `head` must be at: the work the owner approved. */
    commit: z.string(),
    /** The branch the changes should go into. */
    base: z.string(),
  })
  .strict();

export type NewPull = z.output<typeof newPullSchema>;

export interface PullToOpen extends NewPull {
  /** As written in the config. */
  readonly repository: string;
}

/** Checks a request against the configured repositories. Nothing in it is ever changed. */
export function readPullToOpen(req: ActRequest, repositories: readonly string[]): PullToOpen {
  const repository = configured(req.target, repositories);
  const params = newPullSchema.safeParse(req.params);
  if (!params.success) {
    throw refuse("a pull request takes title, text, head, commit, and base, and nothing else");
  }
  const { title, text, head, commit, base } = params.data;
  if (title.trim() === "") throw refuse("the title is empty");
  if (/[\t\n\r\u2028\u2029]/.test(title)) throw refuse("the title must be a single line");
  checkText("title", title, MAX_TITLE_CHARS);
  checkText("description", text);
  // Also keeps out `user:branch`, which would name a branch in somebody's fork.
  if (!isBranchName(head) || !isBranchName(base)) {
    throw refuse("DeskOS cannot use a branch with that name for a pull request");
  }
  if (head === base) throw refuse("a pull request needs two different branches");
  if (!isCommitId(commit)) throw refuse("a pull request needs the full id of the approved commit");
  return { repository, title, text, head, commit, base };
}

/** Everything that will be sent, for the review screen. */
export function pullPreview(pull: PullToOpen): string {
  const lines = [
    `Open a pull request in ${pull.repository}: ${pull.head} into ${pull.base}`,
    `Commit: ${pull.commit}`,
    `Title: ${pull.title}`,
  ];
  return `${lines.join("\n")}\n\n${pull.text.trim() === "" ? "(no description)" : pull.text}`;
}
