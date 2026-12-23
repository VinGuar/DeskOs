import path from "node:path";
import type { DefaultBrowser, RawApp } from "./protocol.ts";

/**
 * What to start for each thing a mode opens, and how to know its window
 * when it appears. Pure: the adapter asks the helper for the facts (Start
 * menu entries, the default browser, whether wt.exe exists) and runs the
 * plan.
 */

export interface Expect {
  /** Process names, without .exe, the new window may belong to. Empty: any new window. */
  readonly processes: readonly string[];
  /** A packaged app's id, as the window's process reports it. */
  readonly aumid?: string;
  /** File Explorer: the folder the window shows. */
  readonly folder?: string;
}

export interface LaunchPlan {
  /** An .exe, a `shell:AppsFolder\` id, or a web address, as ShellExecute takes it. */
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly expect: Expect;
}

export type PlanResult =
  | { readonly ok: true; readonly plan: LaunchPlan }
  | { readonly ok: false; readonly message: string };

/**
 * Quotes one argument the way CommandLineToArgvW reads it back, the rule
 * Node uses for child processes. There is no shell here: the target
 * program parses its own command line.
 */
export function quoteArg(arg: string): string {
  if (arg === "") return '""';
  if (!/[\s"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      slashes += 1;
    } else if (ch === '"') {
      out += `${"\\".repeat(slashes * 2 + 1)}"`;
      slashes = 0;
    } else {
      out += "\\".repeat(slashes) + ch;
      slashes = 0;
    }
  }
  return `${out}${"\\".repeat(slashes * 2)}"`;
}

export function joinArgs(args: readonly string[]): string {
  return args.map(quoteArg).join(" ");
}

/** The program in a registry `shell\open\command` line. */
export function exeFromCommand(command: string): string | null {
  const t = command.trim();
  if (t.startsWith('"')) {
    const end = t.indexOf('"', 1);
    return end > 1 ? t.slice(1, end) : null;
  }
  const m = /^(.+?\.exe)(?:\s|$)/i.exec(t);
  return m?.[1] ?? null;
}

/** File name without folder or `.exe`, lower case. */
export function processName(file: string): string {
  return path.win32
    .basename(file)
    .replace(/\.exe$/i, "")
    .toLowerCase();
}

const CHROMIUM = new Set(["chrome", "msedge", "brave", "vivaldi", "chromium", "opera", "thorium"]);
const FIREFOX = new Set(["firefox", "librewolf", "waterfox", "floorp", "zen"]);

/** How to ask a browser for a new window, which is what a mode places. */
export function newWindowFlag(exe: string): string | null {
  const name = processName(exe);
  if (CHROMIUM.has(name)) return "--new-window";
  if (FIREFOX.has(name)) return "-new-window";
  return null;
}

/** `C:\...` or `\\server\share\...`; nothing relative or drive-relative. */
export function isAbsoluteWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(p);
}

/** `~` and `~\rest` (or `~/rest`) under home; anything else unchanged. */
export function expandHome(p: string, home: string): string {
  const t = p.trim();
  if (t === "~") return home;
  if (t.startsWith("~/") || t.startsWith("~\\")) return path.win32.join(home, t.slice(2));
  return t;
}

/** A full folder path in one spelling: backslashes, no trailing separator except at a root. */
export function normalizeFolder(p: string): string {
  const n = path.win32.normalize(p);
  return /^[A-Za-z]:\\$/.test(n) ? n : n.replace(/[\\/]+$/, "");
}

export function sameFolder(a: string, b: string): boolean {
  return normalizeFolder(a).toLowerCase() === normalizeFolder(b).toLowerCase();
}

/** Packaged apps run from a folder nobody may launch from directly: go by name, as Run does. */
function launchable(exe: string): string {
  return /[\\/]WindowsApps[\\/]/i.test(exe) ? path.win32.basename(exe) : exe;
}

function fullPath(raw: string, home: string, what: string): PlanResult | string {
  const p = expandHome(raw, home);
  if (!isAbsoluteWindowsPath(p)) {
    return { ok: false, message: `${what} needs a full path, like C:\\Users\\you\\notes: ${raw}` };
  }
  return p;
}

export function planFolder(raw: string, home: string): PlanResult {
  const p = fullPath(raw, home, "A folder");
  if (typeof p !== "string") return p;
  const folder = normalizeFolder(p);
  return {
    ok: true,
    plan: { file: "explorer.exe", args: [folder], expect: { processes: ["explorer"], folder } },
  };
}

export function planUrl(url: string, browser: DefaultBrowser | null): PlanResult {
  let href: string;
  try {
    href = new URL(url).href;
  } catch {
    return { ok: false, message: `Not a web address: ${url}` };
  }
  // A flag in disguise can never reach the browser's command line.
  if (!/^https?:\/\//i.test(href)) return { ok: false, message: `Not a web address: ${url}` };
  const exe = browser?.command ? exeFromCommand(browser.command) : null;
  const flag = exe ? newWindowFlag(exe) : null;
  if (exe && flag) {
    return {
      ok: true,
      plan: {
        file: launchable(exe),
        args: [flag, href],
        expect: { processes: [processName(exe)] },
      },
    };
  }
  // An unknown browser: let Windows open the page, then place whatever new window appears.
  return { ok: true, plan: { file: href, args: [], expect: { processes: [] } } };
}

/** Windows Terminal when there is one, else Windows PowerShell (which Windows 11 may host in Terminal). */
export function planTerminal(raw: string, home: string, terminal: string | null): PlanResult {
  const p = fullPath(raw, home, "A terminal");
  if (typeof p !== "string") return p;
  const cwd = normalizeFolder(p);
  if (terminal) {
    // wt reads `;` as "and then"; `\;` is a literal one.
    return {
      ok: true,
      plan: {
        file: launchable(terminal),
        args: ["-w", "new", "-d", cwd.replaceAll(";", "\\;")],
        expect: { processes: ["windowsterminal"] },
      },
    };
  }
  return {
    ok: true,
    plan: {
      file: "powershell.exe",
      args: ["-NoExit"],
      cwd,
      expect: { processes: ["powershell", "windowsterminal", "conhost", "openconsole"] },
    },
  };
}

function exePlan(exe: string, file: string | undefined): PlanResult {
  if (file !== undefined && /\.(bat|cmd)$/i.test(exe)) {
    // cmd.exe would read the file name as commands.
    return { ok: false, message: `A batch file cannot open a file from a mode: ${exe}` };
  }
  return {
    ok: true,
    plan: {
      file: launchable(exe),
      args: file === undefined ? [] : [file],
      expect: { processes: /\.exe$/i.test(exe) ? [processName(exe)] : [] },
    },
  };
}

function same(a: string, b: string): boolean {
  return a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;
}

/**
 * An app by full path, by its Start menu name, by its .exe name among the
 * Start menu's, or by `found`: the .exe App Paths or PATH gave, null when
 * they had none, undefined while not looked up (then a null answer means
 * "look it up and ask again"). With a file to open, only an .exe will do:
 * a packaged app's id cannot take one.
 */
export function planApp(
  app: string,
  rawFile: string | undefined,
  home: string,
  apps: readonly RawApp[],
  found?: string | null,
): PlanResult | null {
  const name = app.trim();
  let file: string | undefined;
  if (rawFile !== undefined) {
    const p = fullPath(rawFile, home, "A file to open");
    if (typeof p !== "string") return p;
    file = p;
  }
  if (isAbsoluteWindowsPath(name)) return exePlan(name, file);
  const bare = name.replace(/\.exe$/i, "");
  const entry =
    apps.find((a) => same(a.name, name)) ??
    apps.find((a) => a.exe !== undefined && same(processName(a.exe), bare));
  if (entry?.exe !== undefined) return exePlan(entry.exe, file);
  if (entry && file === undefined) {
    const packaged = entry.id.includes("!");
    return {
      ok: true,
      plan: {
        file: `shell:AppsFolder\\${entry.id}`,
        args: [],
        expect: packaged ? { processes: [], aumid: entry.id } : { processes: [] },
      },
    };
  }
  if (found) return exePlan(found, file);
  if (found === undefined) return null;
  if (entry) {
    return {
      ok: false,
      message: `${entry.name} cannot open a file from a mode. Use the full path to its .exe instead.`,
    };
  }
  return {
    ok: false,
    message: `${name} was not found. Use its name from the Start menu or the full path to its .exe.`,
  };
}
