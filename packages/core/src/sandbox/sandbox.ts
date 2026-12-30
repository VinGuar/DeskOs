import { realpathSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../clock.ts";
import { defineExtensionPoint } from "../packs/extension-points.ts";

/**
 * Where a job works (SPEC 3.2, F1, 9.5). Providers come from packs; core
 * ships `scratch`. Design: DECISIONS.md "Sandbox providers and pack-swe
 * skeleton (M2-T01)".
 */
export interface SandboxSpec {
  jobId: string;
  workspaceId: string;
  /** Provider-defined target from the job, for example a folder. */
  target: string | undefined;
  /** Folder the provider creates the sandbox under. Owned by DeskOS. */
  root: string;
  /** Absolute folders the job may touch. A target outside them must be refused. */
  allowedRoots: readonly string[];
}

/** Same shape as the job's sandbox record. */
export interface Sandbox {
  readonly provider: string;
  readonly path: string;
  readonly created_at: string;
  readonly meta?: Readonly<Record<string, string>>;
}

export const CHANGE_STATUSES = ["added", "modified", "deleted", "renamed"] as const;
export type ChangeStatus = (typeof CHANGE_STATUSES)[number];

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  /** Previous path, for renames. */
  from?: string;
  /** Line counts; null for binary files. */
  additions: number | null;
  deletions: number | null;
}

export interface SandboxDiff {
  files: ChangedFile[];
  patch: string;
  truncated: boolean;
}

/** One way a provider can hand the work over, for example into the folder it came from. */
export interface DeliveryMode {
  id: string;
  label: string;
  /** The place outside this machine it sends the work to, as in `DeliveryScope.destinations`. */
  destination?: string;
}

/**
 * What one delivery will do, fixed before the owner is asked. `params` goes
 * into the approval request, so the approval binds exactly this work.
 */
export interface PreparedDelivery {
  params: Readonly<Record<string, string>>;
  /** One line for the approval request. */
  summary: string;
}

/** What the workspace allows a delivery to do. */
export interface DeliveryScope {
  /**
   * Places outside this machine the owner lets this workspace's work go to,
   * in the provider's own notation. Absent or empty: none, so a provider
   * must neither offer nor carry out a delivery that leaves the machine.
   */
  destinations?: readonly string[];
}

export interface DeliveryResult {
  summary: string;
  meta?: Readonly<Record<string, string>>;
}

export interface SandboxProvider {
  label: string;
  create(spec: SandboxSpec, signal: AbortSignal): Promise<Sandbox>;
  diff(sandbox: Sandbox, opts: { maxPatchBytes: number }): Promise<SandboxDiff>;
  /** Removes everything the provider created. Safe to call twice. */
  destroy(sandbox: Sandbox): Promise<void>;
  /**
   * Ways this sandbox's work can be delivered. Absent or empty: approving a
   * job only marks it approved and keeps the sandbox.
   */
  deliveryModes?(
    sandbox: Sandbox,
    scope?: DeliveryScope,
  ): readonly DeliveryMode[] | Promise<readonly DeliveryMode[]>;
  /** Fixes the work for one mode (no agent is running). Throws if there is nothing to deliver. */
  prepare?(
    sandbox: Sandbox,
    opts: { mode: string; message: string } & DeliveryScope,
  ): Promise<PreparedDelivery>;
  /**
   * Delivers what `prepare` described. DeskOS calls it only inside
   * ApprovalGate.execute, with the approved params. Must refuse if the work
   * no longer matches them. After success DeskOS destroys the sandbox.
   */
  deliver?(
    sandbox: Sandbox,
    opts: { mode: string; params: Readonly<Record<string, string>> } & DeliveryScope,
  ): Promise<DeliveryResult>;
}

/**
 * Validates the shape but keeps the object itself: parsing with z.object
 * would copy the methods off a class instance and lose `this`.
 */
export const sandboxProviderPoint = defineExtensionPoint(
  "sandbox-provider",
  z.custom<SandboxProvider>(
    (v) =>
      typeof v === "object" &&
      v !== null &&
      typeof (v as SandboxProvider).label === "string" &&
      (v as SandboxProvider).label.length > 0 &&
      typeof (v as SandboxProvider).create === "function" &&
      typeof (v as SandboxProvider).diff === "function" &&
      typeof (v as SandboxProvider).destroy === "function",
    { message: "a sandbox provider needs label, create, diff, and destroy" },
  ),
);

/** Thrown when a job's target is outside the folders it may touch. */
export class SandboxScopeError extends Error {
  constructor(target: string) {
    super(`target is outside this job's allowed folders: ${target}`);
    this.name = "SandboxScopeError";
  }
}

/**
 * True when `candidate` is one of `roots` or inside one, after resolving
 * symlinks on both sides. Compares case-insensitively on Windows and macOS
 * default volumes, where different case names the same folder.
 */
export function isInsideRoots(candidate: string, roots: readonly string[]): boolean {
  const real = realOrResolved(candidate);
  const fold = process.platform === "win32" || process.platform === "darwin";
  const norm = (p: string) => (fold ? p.toLowerCase() : p);
  return roots.some((root) => {
    const r = norm(realOrResolved(root));
    const c = norm(real);
    return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  });
}

/** Links followed, when it exists. */
export function realOrResolved(p: string): string {
  try {
    return realpathSync.native(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

/** Short, filesystem-safe name for a job's sandbox folder. */
export function sandboxDirName(jobId: string): string {
  const safe = jobId.replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  if (safe.length === 0) throw new Error(`job id has no usable characters: ${jobId}`);
  return safe;
}

/**
 * An empty folder per job. Diff lists every file in it as added; there is no
 * base to compare with.
 */
export class ScratchSandboxProvider implements SandboxProvider {
  readonly label = "Scratch folder";
  readonly #clock: Clock;

  constructor(opts: { clock?: Clock } = {}) {
    this.#clock = opts.clock ?? systemClock;
  }

  async create(spec: SandboxSpec, signal: AbortSignal): Promise<Sandbox> {
    signal.throwIfAborted();
    if (!path.isAbsolute(spec.root)) throw new Error("sandbox root must be absolute");
    const dir = path.join(spec.root, sandboxDirName(spec.jobId));
    await mkdir(dir, { recursive: true });
    return Object.freeze({
      provider: "scratch",
      path: dir,
      created_at: new Date(this.#clock.now()).toISOString(),
    });
  }

  async diff(sandbox: Sandbox, opts: { maxPatchBytes: number }): Promise<SandboxDiff> {
    const files: ChangedFile[] = [];
    let patch = "";
    let truncated = false;
    for (const rel of await listFiles(sandbox.path)) {
      const text = await readFile(path.join(sandbox.path, rel)).catch(() => null);
      const binary = text === null || text.includes(0);
      const lines = binary ? null : splitLines(text.toString("utf8"));
      files.push({
        path: rel,
        status: "added",
        additions: lines ? lines.length : null,
        deletions: binary ? null : 0,
      });
      if (lines && !truncated) {
        const piece = addedFilePatch(rel, lines, text?.toString("utf8") ?? "");
        if (Buffer.byteLength(patch + piece) > opts.maxPatchBytes) truncated = true;
        else patch += piece;
      }
    }
    return { files, patch, truncated };
  }

  async destroy(sandbox: Sandbox): Promise<void> {
    await rm(sandbox.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Lines as a diff counts them: a trailing line break does not start another line. */
export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** A unified diff for a new file, so every provider's patch renders the same way. */
function addedFilePatch(rel: string, lines: readonly string[], text: string): string {
  let out = `--- /dev/null\n+++ b/${rel}\n`;
  if (lines.length === 0) return out;
  out += `@@ -0,0 +1,${lines.length} @@\n`;
  for (const line of lines) out += `+${line}\n`;
  if (!/\n$/.test(text)) out += "\\ No newline at end of file\n";
  return out;
}

/** Files under dir, relative, `/` separated, sorted. Symlinks are listed, never followed. */
async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(path.join(dir, prefix), { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    const info = await lstat(path.join(dir, rel));
    if (info.isDirectory()) out.push(...(await listFiles(dir, rel)));
    else out.push(rel);
  }
  return out.sort();
}
