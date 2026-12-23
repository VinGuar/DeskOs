import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { type RunProcessResult, runProcess } from "@deskos/core";
import { firstLine, HelperError, messageOf } from "@deskos/os-helper";

/**
 * Builds the Mac helper from helper.m with clang from Apple's Command Line
 * Tools, once per version of the source: the binary is kept in the config
 * folder under a hash of the source, the flags, and the CPU. Nothing
 * compiled is ever committed.
 */

export const CLANG_ARGS: readonly string[] = [
  "-x",
  "objective-c",
  "-fobjc-arc",
  "-O2",
  "-mmacosx-version-min=11.0",
  "-Wall",
  "-Wno-deprecated-declarations",
  "-framework",
  "Cocoa",
  "-framework",
  "Carbon",
  "-framework",
  "ApplicationServices",
  "-framework",
  "CoreGraphics",
];

export const TOOLS_MESSAGE =
  "DeskOS needs Apple's Command Line Tools to arrange windows on a Mac. Install them with xcode-select --install in Terminal (git needs them too), then try again.";

export type Run = (
  command: string,
  args: readonly string[],
  opts: { readonly input?: string; readonly timeoutMs: number },
) => Promise<RunProcessResult>;

const defaultRun: Run = (command, args, opts) =>
  runProcess(command, args, {
    timeoutMs: opts.timeoutMs,
    ...(opts.input === undefined ? {} : { input: opts.input }),
  });

export function helperSource(): string {
  return readFileSync(new URL("./helper/helper.m", import.meta.url), "utf8");
}

export function helperKey(source: string, arch: string = process.arch): string {
  return createHash("sha256")
    .update(JSON.stringify([source, CLANG_ARGS, arch]))
    .digest("hex")
    .slice(0, 16);
}

export function helperFolder(configDir: string): string {
  return path.join(configDir, "desk-helper");
}

export function helperPath(configDir: string, key: string): string {
  return path.join(helperFolder(configDir), key, "deskos-desk");
}

/**
 * The developer folder when the Command Line Tools or Xcode are there.
 * Asks xcode-select, which never starts the installer the way running a
 * missing clang would.
 */
export async function developerDir(
  run: Run,
  exists: (p: string) => boolean,
): Promise<string | null> {
  let r: RunProcessResult;
  try {
    r = await run("/usr/bin/xcode-select", ["-p"], { timeoutMs: 15_000 });
  } catch {
    return null;
  }
  const dir = r.stdout.trim();
  if (r.code !== 0 || dir === "") return null;
  const clangs = [
    path.posix.join(dir, "usr", "bin", "clang"),
    path.posix.join(dir, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin", "clang"),
  ];
  return clangs.some(exists) ? dir : null;
}

/** The first line clang marks as an error, else its first line. */
export function compileError(stderr: string): string {
  const error = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => / error: /.test(` ${l}`) || l.startsWith("error:"));
  return (error ?? firstLine(stderr)).slice(0, 300);
}

export interface PrepareOptions {
  configDir: string;
  run?: Run;
  exists?: (p: string) => boolean;
  source?: string;
  arch?: string;
}

/**
 * The helper binary for this source, built on first use. Throws a
 * HelperError: `tools` without the Command Line Tools, `compile` when
 * clang fails.
 */
export async function prepareHelper(opts: PrepareOptions): Promise<string> {
  const source = opts.source ?? helperSource();
  const run = opts.run ?? defaultRun;
  const exists = opts.exists ?? existsSync;
  const key = helperKey(source, opts.arch);
  const target = helperPath(opts.configDir, key);
  if (exists(target)) return target;
  if ((await developerDir(run, exists)) === null) throw new HelperError(TOOLS_MESSAGE, "tools");
  mkdirSync(path.dirname(target), { recursive: true });
  // Two daemons may build at once: each writes its own file, and the rename is atomic.
  const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  let r: RunProcessResult;
  try {
    r = await run("/usr/bin/clang", [...CLANG_ARGS, "-o", temp, "-"], {
      input: source,
      timeoutMs: 180_000,
    });
  } catch (err) {
    rmSync(temp, { force: true });
    throw new HelperError(`Could not build the Mac helper: ${messageOf(err)}`, "compile");
  }
  if (r.code !== 0 || !exists(temp)) {
    rmSync(temp, { force: true });
    if (r.timedOut) throw new HelperError("Building the Mac helper took too long.", "compile");
    const detail = compileError(r.stderr);
    throw new HelperError(
      detail ? `Could not build the Mac helper: ${detail}` : "Could not build the Mac helper.",
      "compile",
    );
  }
  chmodSync(temp, 0o755);
  renameSync(temp, target);
  removeOldBuilds(opts.configDir, key);
  return target;
}

/** Builds of older sources; best effort. */
function removeOldBuilds(configDir: string, keep: string): void {
  let entries: string[];
  try {
    entries = readdirSync(helperFolder(configDir));
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry === keep || !/^[0-9a-f]{16}$/.test(entry)) continue;
    try {
      rmSync(path.join(helperFolder(configDir), entry), { recursive: true, force: true });
    } catch {
      // In use by another daemon, or already gone.
    }
  }
}
