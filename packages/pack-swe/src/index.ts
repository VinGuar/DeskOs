/**
 * Software engineering pack (SPEC 3.4). M2-T01: vocabulary and the git
 * worktree sandbox provider. The agent runner, queue, and review screens
 * arrive in later M2 tasks.
 */
import { definePack, sandboxProviderPoint } from "@deskos/core";
import { type WorktreeProviderOptions, WorktreeSandboxProvider } from "./worktree-provider.ts";

export {
  BRANCH_PREFIX,
  GitError,
  MERGE_MODE,
  MergeConflictError,
  PUSH_MODE,
  parseNameStatus,
  parseNumstat,
  RemoteError,
  WorkChangedError,
  type WorktreeProviderOptions,
  WorktreeSandboxProvider,
} from "./worktree-provider.ts";

export function createSwePack(opts: WorktreeProviderOptions = {}) {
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
    ],
  });
}

export const swePack = createSwePack();
