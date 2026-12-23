import path from "node:path";
import { classesOf, type DesktopEntry, expandExec } from "./desktop-entries.ts";

/**
 * What to start for each kind of thing a mode opens, and which windows to
 * wait for. Pure: the adapter finds the entries and programs first.
 */

/** One program to start: never a shell line. */
export interface LinuxLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
}

/** The window a launch should produce. */
export interface Expect {
  /** Lower-case WM_CLASS values. Empty: any new window. */
  readonly classes: readonly string[];
  /** The file or folder its title should name, for reuse and tabs. */
  readonly document?: string;
}

export interface LaunchPlan {
  readonly launch: LinuxLaunch;
  readonly expect: Expect;
}

export type PlanResult =
  | { readonly ok: true; readonly plan: LaunchPlan }
  | { readonly ok: false; readonly message: string };

/** `~` and `~/x` mean the home folder. */
export function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.posix.join(home, p.slice(2));
  return p;
}

/** A normalized absolute path, or null for anything relative. */
export function absolutePath(p: string, home: string): string | null {
  const t = expandHome(p.trim(), home);
  if (!t.startsWith("/")) return null;
  const n = path.posix.normalize(t);
  return n.length > 1 ? n.replace(/\/+$/, "") : n;
}

function fromEntry(entry: DesktopEntry, targets: readonly string[], cwd?: string): LinuxLaunch {
  const [command, ...args] = expandExec(entry, targets);
  return { command: command ?? "", args, ...(cwd === undefined ? {} : { cwd }) };
}

/** `xdg-open` when nothing better is known: macOS-style "open with the default". */
function xdgOpen(command: string, target: string): LaunchPlan {
  return { launch: { command, args: [target] }, expect: { classes: [] } };
}

export function planFolder(
  folder: string,
  home: string,
  fileManager: DesktopEntry | null,
  opener: string | null,
): PlanResult {
  const p = absolutePath(folder, home);
  if (p === null) {
    return {
      ok: false,
      message: `A folder needs a full path, like ~/notes or /home/you/notes: ${folder}`,
    };
  }
  if (fileManager) {
    return {
      ok: true,
      plan: {
        launch: fromEntry(fileManager, [p]),
        expect: { classes: classesOf(fileManager), document: p },
      },
    };
  }
  if (opener)
    return { ok: true, plan: { ...xdgOpen(opener, p), expect: { classes: [], document: p } } };
  return { ok: false, message: "No file manager was found to open folders with." };
}

/** A terminal DeskOS knows how to start in a folder, in a window of its own. */
export interface TerminalKind {
  readonly name: string;
  readonly args: (dir: string) => readonly string[];
  readonly classes: readonly string[];
}

export const TERMINALS: readonly TerminalKind[] = [
  {
    name: "ptyxis",
    args: (d) => ["--new-window", "--working-directory", d],
    classes: ["org.gnome.ptyxis", "ptyxis"],
  },
  {
    name: "gnome-terminal",
    args: (d) => ["--window", `--working-directory=${d}`],
    classes: ["gnome-terminal-server", "gnome-terminal"],
  },
  { name: "kgx", args: (d) => ["--working-directory", d], classes: ["org.gnome.console", "kgx"] },
  { name: "konsole", args: (d) => ["--workdir", d], classes: ["konsole"] },
  {
    name: "xfce4-terminal",
    args: (d) => ["--window", "--working-directory", d],
    classes: ["xfce4-terminal"],
  },
  {
    name: "mate-terminal",
    args: (d) => ["--window", "--working-directory", d],
    classes: ["mate-terminal"],
  },
  {
    name: "tilix",
    args: (d) => ["--working-directory", d],
    classes: ["tilix", "com.gexperts.tilix"],
  },
  { name: "terminator", args: (d) => ["--working-directory", d], classes: ["terminator"] },
  { name: "kitty", args: (d) => ["--directory", d], classes: ["kitty"] },
  { name: "alacritty", args: (d) => ["--working-directory", d], classes: ["alacritty"] },
  {
    name: "wezterm",
    args: (d) => ["start", "--cwd", d],
    classes: ["org.wezfurlong.wezterm", "wezterm"],
  },
  { name: "foot", args: (d) => ["--working-directory", d], classes: ["foot"] },
  { name: "lxterminal", args: (d) => ["--working-directory", d], classes: ["lxterminal"] },
  { name: "qterminal", args: (d) => ["--workdir", d], classes: ["qterminal"] },
  { name: "xterm", args: () => [], classes: ["xterm"] },
];

/** Each desktop's own terminal goes first when it is installed. */
const DESKTOP_TERMINALS: Record<string, string> = {
  kde: "konsole",
  xfce: "xfce4-terminal",
  mate: "mate-terminal",
  lxde: "lxterminal",
  lxqt: "qterminal",
};

/** A known terminal by its program name (`gnome-terminal.wrapper` counts as gnome-terminal). */
export function terminalKind(program: string): TerminalKind | null {
  const base = path.posix.basename(program).replace(/\.wrapper$/, "");
  return TERMINALS.find((t) => t.name === base) ?? null;
}

/**
 * The order to look for a terminal in: `$TERMINAL`, then what the system
 * calls its terminal (Debian's x-terminal-emulator), then the desktop's own,
 * then the rest.
 */
export function terminalOrder(
  env: Readonly<Record<string, string | undefined>>,
  systemTerminal: string | null,
): TerminalKind[] {
  const order: TerminalKind[] = [];
  const add = (t: TerminalKind | null) => {
    if (t && !order.includes(t)) order.push(t);
  };
  if (env.TERMINAL) add(terminalKind(env.TERMINAL));
  if (systemTerminal) add(terminalKind(systemTerminal));
  for (const d of (env.XDG_CURRENT_DESKTOP ?? "").toLowerCase().split(":")) {
    const name = DESKTOP_TERMINALS[d];
    if (name) add(terminalKind(name));
  }
  for (const t of TERMINALS) add(t);
  return order;
}

export interface Terminal {
  readonly kind: TerminalKind;
  readonly command: string;
}

export function planTerminal(cwd: string, home: string, terminal: Terminal | null): PlanResult {
  const p = absolutePath(cwd, home);
  if (p === null) {
    return { ok: false, message: `A terminal needs a full path to start in, like ~/code: ${cwd}` };
  }
  if (terminal === null) {
    return {
      ok: false,
      message: "No terminal was found. Install one DeskOS knows, like gnome-terminal or konsole.",
    };
  }
  return {
    ok: true,
    plan: {
      // The folder twice: terminals that ignore the flag still start where they are started.
      launch: { command: terminal.command, args: [...terminal.kind.args(p)], cwd: p },
      expect: { classes: [...terminal.kind.classes] },
    },
  };
}

const CHROMIUM = /chrom|brave|edge|vivaldi|opera/;
const FIREFOX = /firefox|librewolf|waterfox|floorp/;

/** Puts a flag right before the page, or before Flatpak's `@@u` marker around it. */
function withFlag(launch: LinuxLaunch, href: string, flag: string): LinuxLaunch {
  const args = [...launch.args];
  let at = args.lastIndexOf(href);
  if (at < 0) return { ...launch, args: [...args, flag] };
  if (args[at - 1] === "@@u") at -= 1;
  args.splice(at, 0, flag);
  return { ...launch, args };
}

/**
 * A page in the default browser, in a new window where the browser takes
 * the request (Chromium and Firefox families); others decide themselves.
 */
export function planUrl(
  url: string,
  browser: DesktopEntry | null,
  opener: string | null,
): PlanResult {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, message: `Not a web address: ${url}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: `Not a web address: ${url}` };
  }
  const href = parsed.href;
  if (browser === null) {
    if (opener) return { ok: true, plan: xdgOpen(opener, href) };
    return { ok: false, message: "No web browser was found." };
  }
  const family = `${browser.id} ${browser.exec.join(" ")}`.toLowerCase();
  let launch = fromEntry(browser, [href]);
  if (CHROMIUM.test(family)) launch = withFlag(launch, href, "--new-window");
  else if (FIREFOX.test(family)) launch = withFlag(launch, href, "-new-window");
  return { ok: true, plan: { launch, expect: { classes: classesOf(browser) } } };
}

/** An app as the adapter found it: a desktop entry, or a program on disk. */
export type FoundApp = { readonly entry: DesktopEntry } | { readonly command: string };

/**
 * What to ask for: a name or id from the applications menu, a command, or
 * a full path. Null when it cannot be any of those.
 */
export function appQuery(app: string, home: string): string | null {
  const t = app.trim();
  if (t === "") return null;
  if (t.startsWith("~") || t.startsWith("/")) return absolutePath(t, home);
  return t.includes("/") ? null : t;
}

export function planApp(
  app: string,
  file: string | undefined,
  home: string,
  found: FoundApp | null,
): PlanResult {
  if (found === null) {
    return {
      ok: false,
      message: `${app} was not found. Use its name from the applications menu, like Visual Studio Code, a command like code, or the full path to the program.`,
    };
  }
  let p: string | undefined;
  if (file !== undefined) {
    const abs = absolutePath(file, home);
    if (abs === null) {
      return { ok: false, message: `A file needs a full path, like ~/notes/plan.md: ${file}` };
    }
    p = abs;
  }
  const targets = p === undefined ? [] : [p];
  const document = p === undefined ? {} : { document: p };
  if ("entry" in found) {
    if (found.entry.terminal) {
      return {
        ok: false,
        message: `${found.entry.name} runs in a terminal. Open a terminal in the mode and start it there.`,
      };
    }
    return {
      ok: true,
      plan: {
        launch: fromEntry(found.entry, targets),
        expect: { classes: classesOf(found.entry), ...document },
      },
    };
  }
  const base = path.posix.basename(found.command).toLowerCase();
  return {
    ok: true,
    plan: {
      launch: { command: found.command, args: targets },
      expect: { classes: [base], ...document },
    },
  };
}
