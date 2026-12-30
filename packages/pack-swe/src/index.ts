/**
 * Software engineering pack (SPEC 3.4): vocabulary, the git worktree sandbox
 * provider, and what the repository says about a work item.
 */
import { contextProviderPoint, definePack, sandboxProviderPoint } from "@deskos/core";
import type { GitOptions } from "./git.ts";
import { GitContextProvider } from "./git-context.ts";
import { WorktreeSandboxProvider } from "./worktree-provider.ts";

export { GitError, type GitOptions } from "./git.ts";
export { type GitContextOptions, GitContextProvider } from "./git-context.ts";
export {
  BRANCH_PREFIX,
  MERGE_MODE,
  MergeConflictError,
  PUSH_MODE,
  parseNameStatus,
  parseNumstat,
  RemoteError,
  WorkChangedError,
  WorktreeSandboxProvider,
} from "./worktree-provider.ts";

export function createSwePack(opts: GitOptions = {}) {
  return definePack({
    manifest: {
      id: "swe",
      version: "0.1.0",
      name: "Software engineering",
      description: "Agent runs in git worktrees, reviews, and the engineering workflow.",
      optional: ["vcs", "chat", "email", "calendar"],
      vocabulary: {
        work_item: { singular: "Ticket", plural: "Tickets" },
        artifact: { singular: "Change", plural: "Changes" },
        thread: { singular: "Discussion", plural: "Discussions" },
        sandbox: { singular: "Worktree", plural: "Worktrees" },
        job: { singular: "Agent run", plural: "Agent runs" },
      },
    },
    features: [
      {
        id: "worktrees",
        register(ctx) {
          ctx.contribute(sandboxProviderPoint, "git-worktree", new WorktreeSandboxProvider(opts));
        },
      },
      {
        id: "context",
        register(ctx) {
          const { folder } = ctx;
          if (folder !== null)
            ctx.contribute(
              contextProviderPoint,
              "repository",
              new GitContextProvider({ ...opts, folder }),
            );
        },
      },
    ],
  });
}

export const swePack = createSwePack();
