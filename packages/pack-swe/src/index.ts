/**
 * Software engineering pack (SPEC 3.4): vocabulary, the git worktree sandbox
 * provider, what the repository, its pull requests, and the terminal say about
 * a work item, and failing checks for the triage list.
 */
import {
  contextProviderPoint,
  definePack,
  sandboxProviderPoint,
  triageSignalPoint,
} from "@deskos/core";
import { CheckSignals } from "./check-signals.ts";
import type { GitOptions } from "./git.ts";
import { GitContextProvider } from "./git-context.ts";
import { PullRequestContextProvider } from "./pull-context.ts";
import { TerminalContextProvider } from "./terminal-context.ts";
import { WorktreeSandboxProvider } from "./worktree-provider.ts";

export { CheckSignals } from "./check-signals.ts";
export { GitError, type GitOptions } from "./git.ts";
export { checkedOutBranch, type GitContextOptions, GitContextProvider } from "./git-context.ts";
export { PullRequestContextProvider } from "./pull-context.ts";
export { TerminalContextProvider } from "./terminal-context.ts";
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
          const { folder, items, terminal } = ctx;
          if (folder !== null)
            ctx.contribute(
              contextProviderPoint,
              "repository",
              new GitContextProvider({ ...opts, folder }),
            );
          if (items !== null)
            ctx.contribute(
              contextProviderPoint,
              "pull-requests",
              new PullRequestContextProvider(items),
            );
          if (terminal !== null)
            ctx.contribute(contextProviderPoint, "terminal", new TerminalContextProvider(terminal));
        },
      },
      {
        id: "triage",
        register(ctx) {
          const { items } = ctx;
          if (items !== null) ctx.contribute(triageSignalPoint, "checks", new CheckSignals(items));
        },
      },
    ],
  });
}

export const swePack = createSwePack();
