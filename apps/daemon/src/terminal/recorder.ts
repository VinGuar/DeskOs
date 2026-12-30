import path from "node:path";
import { type Clock, isInsideRoots, TerminalHistory } from "@deskos/core";
import { checkedOutBranch } from "@deskos/pack-swe";
import { readDaemonConfig } from "../daemon.ts";
import type { WorkspaceConfig } from "../workspace-runtime.ts";

/**
 * Puts a command the owner ran in the history of the workspace it ran in
 * (M5-T01 part 3b). Works in a process of its own: needs no running daemon
 * and no token. Design: DECISIONS.md "Recording commands (M5-T01, part 3b-1)".
 */

export interface RecorderOptions {
  configDir: string;
  /** Where the command runs. Absolute. */
  cwd: string;
  clock?: Clock;
}

export interface RanCommand {
  /** As it was typed: a space in front keeps it out. */
  command: string;
  exitCode: number | null;
  /** Null: not known. */
  output: string | null;
}

export interface Recorder {
  /** Null when it was kept, else why not. */
  add(ran: RanCommand): Promise<string | null>;
}

/** Looks up what is checked out now, so make it when the command starts or right after it. */
export async function openRecorder(opts: RecorderOptions): Promise<Recorder> {
  const config = await readDaemonConfig(opts.configDir);
  const workspace = workspaceOf(config.workspaces, opts.cwd);
  if (!workspace) return refusing("this folder is in no workspace");
  if (!workspace.terminal.capture)
    return refusing(`terminal history is off for the workspace ${workspace.name}`);
  const checkout = await checkedOutBranch(opts.cwd, workspace.path);
  const history = new TerminalHistory({
    internalDir: path.join(workspace.path, ".deskos"),
    workspaceId: workspace.id,
    folder: workspace.path,
    ...(workspace.terminal.keep_days ? { keepDays: workspace.terminal.keep_days } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  return {
    async add(ran) {
      const record = await history.add({ ...ran, cwd: opts.cwd, checkout });
      return record ? null : "it is empty or starts with a space";
    },
  };
}

const refusing = (why: string): Recorder => ({ add: async () => why });

/**
 * The innermost workspace that holds the folder. Its setting alone counts: a
 * command run in a workspace with this off never goes to one around it.
 */
function workspaceOf(
  workspaces: readonly WorkspaceConfig[],
  cwd: string,
): WorkspaceConfig | undefined {
  let found: WorkspaceConfig | undefined;
  for (const w of workspaces) {
    if (!isInsideRoots(cwd, [w.path])) continue;
    const isDeeper =
      !found || (isInsideRoots(w.path, [found.path]) && !isInsideRoots(found.path, [w.path]));
    if (isDeeper) found = w;
  }
  return found;
}

/** Longer ones are left out by the history anyway. */
const MAX_TYPED_CHARS = 64_000;

/** The typed command from a pipe: without the mark some shells put first, and otherwise as it is. */
export async function readTyped(input: AsyncIterable<unknown>): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk as Uint8Array);
    chunks.push(bytes);
    size += bytes.length;
    if (size > MAX_TYPED_CHARS) break;
  }
  return Buffer.concat(chunks)
    .toString("utf8")
    .replace(/^\uFEFF/, "");
}

/** `terminal-main.ts run` was typed: that one is kept by `run`, with its output. */
export const keepsItself = (command: string): boolean =>
  /\bterminal-main\.ts["']?\s+run\b/.test(command);
