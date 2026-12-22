import { statSync } from "node:fs";
import path from "node:path";

export interface ResolvedCommand {
  command: string;
  args: string[];
  /** Pass to `runProcess`: the `cmd.exe` route builds its own quoting. */
  windowsVerbatimArguments: boolean;
}

/** A token the `cmd.exe` route cannot pass through safely. */
export class UnsafeCommandError extends Error {
  constructor(token: string) {
    super(
      `cannot run a .cmd or .bat program with this argument (quotes, %, !, ^, &, |, <, >, line breaks, and a trailing backslash are refused): ${token}`,
    );
    this.name = "UnsafeCommandError";
  }
}

export class CommandNotFoundError extends Error {
  constructor(command: string) {
    super(`program not found: ${command}`);
    this.name = "CommandNotFoundError";
  }
}

/** Characters cmd.exe treats specially even inside quotes, or that end a quoted token, or that a batch file could re-expand. */
const CMD_UNSAFE = /["%!^&|<>\r\n\0]/;

/**
 * How to start `command` with `args` without a shell string (CLAUDE.md
 * rule). On macOS and Linux, and for `.exe` programs on Windows, that is the
 * command itself. On Windows the program is looked up on PATH (never in the
 * working folder) and started by its full path. Windows refuses to start `.cmd` and `.bat` files (the
 * shims that `npm`, `pnpm`, and `yarn` install) without a shell, so those go
 * through `cmd.exe /d /s /c` with every token quoted, after refusing any
 * character cmd.exe could interpret. Design: DECISIONS.md "Post-run tests
 * (M2-T05)".
 */
export function resolveCommand(
  command: string,
  args: readonly string[],
  opts: {
    cwd?: string;
    env?: Readonly<Record<string, string | undefined>>;
    platform?: string;
    /** For tests on other platforms: whether a file exists. */
    isFile?: (p: string) => boolean;
  } = {},
): ResolvedCommand {
  const platform = opts.platform ?? process.platform;
  const plain = { command, args: [...args], windowsVerbatimArguments: false };
  if (platform !== "win32") return plain;
  const env = opts.env ?? process.env;
  const found = findOnWindows(command, env, opts.cwd, opts.isFile ?? isFile);
  // Without a full path, Windows would also look in the working folder, which the agent controls.
  if (!found) throw new CommandNotFoundError(command);
  if (!/\.(cmd|bat)$/i.test(found)) return { ...plain, command: found };
  for (const token of [found, ...args]) {
    // A trailing backslash would escape the closing quote for the program the shim starts.
    if (CMD_UNSAFE.test(token) || token.endsWith("\\")) throw new UnsafeCommandError(token);
  }
  const line = [found, ...args].map((t) => `"${t}"`).join(" ");
  return {
    command: envValue(env, "ComSpec") ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

/** The file Windows would start for `command`: PATH and PATHEXT search. */
function findOnWindows(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string | undefined,
  exists: (p: string) => boolean,
): string | null {
  const win = path.win32;
  const exts = (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter((e) => e.length > 0);
  const hasExt = win.extname(command).length > 0;
  const candidates = (base: string) =>
    hasExt ? [base, ...exts.map((e) => base + e)] : exts.map((e) => base + e);
  const hasDir = /[\\/]/.test(command) || win.isAbsolute(command);
  const dirs = hasDir
    ? [win.resolve(cwd ?? process.cwd(), win.dirname(command))]
    : // A bare name means PATH only: never the working folder, which the agent controls.
      (envValue(env, "PATH") ?? "")
        .split(";")
        .map((d) => d.replace(/^"(.*)"$/, "$1"))
        .filter((d) => d.length > 0);
  const name = win.basename(command);
  for (const dir of dirs) {
    for (const file of candidates(win.join(dir, name))) {
      if (exists(file)) return file;
    }
  }
  return null;
}

/** Windows variable names ignore case; a plain object does not. The first match wins. */
function envValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const want = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === want && value !== undefined) return value;
  }
  return undefined;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}
