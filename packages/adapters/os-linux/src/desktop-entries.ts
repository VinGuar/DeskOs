import path from "node:path";

/**
 * Desktop entries (the freedesktop.org Desktop Entry spec): what an
 * applications menu lists, how each app starts, and which app is the
 * default for folders and web pages (MIME Applications spec). Pure: the
 * adapter reads the files.
 */

export interface DesktopEntry {
  /** The desktop file id without `.desktop`: `org.gnome.Nautilus`, `code`. */
  readonly id: string;
  readonly file: string;
  readonly name: string;
  /** Exec split into arguments, field codes (`%U`) still in. */
  readonly exec: readonly string[];
  readonly icon?: string;
  readonly startupWMClass?: string;
  readonly mimeTypes: readonly string[];
  /** Runs in a terminal (a command-line app). */
  readonly terminal: boolean;
  readonly noDisplay: boolean;
}

/** Groups of an INI-style file (desktop entries, mimeapps.list): key to value, comments dropped. */
export function parseIni(text: string): Map<string, Map<string, string>> {
  const groups = new Map<string, Map<string, string>>();
  let group: Map<string, string> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      const name = header[1] ?? "";
      // The first group of a name wins; a repeated one is ignored.
      group = groups.has(name) ? null : new Map();
      if (group) groups.set(name, group);
      continue;
    }
    const eq = line.indexOf("=");
    if (group === null || eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!group.has(key)) group.set(key, line.slice(eq + 1).trim());
  }
  return groups;
}

/** The string escapes of the spec: \s \n \t \r \\. */
export function unescapeValue(value: string): string {
  return value.replace(/\\([sntr\\])/g, (_m, c: string) => {
    switch (c) {
      case "s":
        return " ";
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      default:
        return "\\";
    }
  });
}

/**
 * Exec's arguments: separated by spaces, double quotes around one, and
 * inside quotes a backslash before " ` $ \. Null when a quote is not closed.
 */
export function splitExec(exec: string): string[] | null {
  const args: string[] = [];
  let current = "";
  let started = false;
  let quoted = false;
  for (let i = 0; i < exec.length; i++) {
    const c = exec.charAt(i);
    if (quoted) {
      const next = exec.charAt(i + 1);
      if (c === "\\" && '"`$\\'.includes(next) && next !== "") {
        current += next;
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        current += c;
      }
    } else if (c === " " || c === "\t") {
      if (started) args.push(current);
      current = "";
      started = false;
    } else if (c === '"') {
      quoted = true;
      started = true;
    } else {
      current += c;
      started = true;
    }
  }
  if (quoted) return null;
  if (started) args.push(current);
  return args;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(";")
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

/** An application entry from a file's text, or null when it is not one DeskOS can start. */
export function parseDesktopEntry(id: string, file: string, text: string): DesktopEntry | null {
  const keys = parseIni(text).get("Desktop Entry");
  if (!keys) return null;
  if (keys.get("Type") !== "Application" || keys.get("Hidden") === "true") return null;
  const name = unescapeValue(keys.get("Name") ?? "").trim();
  const execText = keys.get("Exec");
  if (name === "" || execText === undefined) return null;
  const exec = splitExec(unescapeValue(execText));
  if (exec === null || exec.length === 0) return null;
  const icon = keys.get("Icon");
  const wmClass = keys.get("StartupWMClass");
  return {
    id,
    file,
    name,
    exec,
    ...(icon ? { icon: unescapeValue(icon) } : {}),
    ...(wmClass ? { startupWMClass: unescapeValue(wmClass) } : {}),
    mimeTypes: list(keys.get("MimeType")),
    terminal: keys.get("Terminal") === "true",
    noDisplay: keys.get("NoDisplay") === "true",
  };
}

/** Whether Hidden=true: such a file hides entries of the same id from lower folders. */
export function isHiddenEntry(text: string): boolean {
  return parseIni(text).get("Desktop Entry")?.get("Hidden") === "true";
}

/** The desktop file id of `<dir>/a/b.desktop`: `a-b`. */
export function entryId(dir: string, file: string): string {
  return path.posix
    .relative(dir, file)
    .replace(/\.desktop$/, "")
    .split("/")
    .join("-");
}

/**
 * The arguments to run, with files or web addresses in. Codes Exec does not
 * have get the targets appended, the way launchers do.
 */
export function expandExec(entry: DesktopEntry, targets: readonly string[] = []): string[] {
  const out: string[] = [];
  let used = targets.length === 0;
  for (const arg of entry.exec) {
    switch (arg) {
      case "%f":
      case "%u":
        if (targets[0] !== undefined) out.push(targets[0]);
        used = true;
        continue;
      case "%F":
      case "%U":
        out.push(...targets);
        used = true;
        continue;
      case "%i":
        if (entry.icon) out.push("--icon", entry.icon);
        continue;
      case "%d":
      case "%D":
      case "%n":
      case "%N":
      case "%v":
      case "%m":
        continue;
    }
    out.push(
      arg.replace(/%([fFuUck%])/g, (_m, code: string) => {
        switch (code) {
          case "%":
            return "%";
          case "c":
            return entry.name;
          case "k":
            return entry.file;
          default:
            used = true;
            return targets[0] ?? "";
        }
      }),
    );
  }
  if (!used) out.push(...targets);
  return out;
}

const WRAPPERS = new Set(["env", "sh", "bash", "gtk-launch", "snap", "nice", "ionice"]);

/** The program an entry runs, past `env VAR=x` and the like: its id for Flatpak apps. */
export function programOf(exec: readonly string[]): string {
  let i = 0;
  while (i < exec.length) {
    const arg = exec[i] ?? "";
    const base = path.posix.basename(arg);
    if (base === "flatpak") {
      const run = exec.indexOf("run", i);
      const app = exec.slice(run + 1).find((a) => !a.startsWith("-"));
      return run >= 0 && app ? app : base;
    }
    // Wrappers, their flags and numbers (`nice -n 5`), and `VAR=value`.
    const skip =
      WRAPPERS.has(base) ||
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg) ||
      arg.startsWith("-") ||
      /^\d+$/.test(arg);
    if (skip) {
      i++;
      continue;
    }
    return base;
  }
  return path.posix.basename(exec[0] ?? "");
}

/** WM_CLASS values its windows are likely to have, lower case. */
export function classesOf(entry: DesktopEntry): string[] {
  const out = new Set<string>();
  const add = (v: string | undefined) => {
    const t = v?.trim().toLowerCase();
    if (t) out.add(t);
  };
  add(entry.startupWMClass);
  add(entry.id);
  // Reverse-DNS ids (org.gnome.Nautilus): older builds use the last part.
  if (entry.id.includes(".")) add(entry.id.split(".").at(-1));
  const program = programOf(entry.exec);
  add(program);
  if (program.includes(".")) add(program.split(".").at(-1));
  return [...out];
}

/**
 * The entry a mode means by `app`: its desktop file id, its name in the
 * menu, the last part of a reverse-DNS id, or the program it runs. Case is
 * ignored; earlier folders win.
 */
export function findEntry(entries: readonly DesktopEntry[], app: string): DesktopEntry | null {
  const want = app
    .trim()
    .toLowerCase()
    .replace(/\.desktop$/, "");
  if (want === "") return null;
  const usable = entries.filter((e) => !e.terminal);
  return (
    usable.find((e) => e.id.toLowerCase() === want) ??
    usable.find((e) => e.name.toLowerCase() === want) ??
    usable.find((e) => e.id.includes(".") && e.id.split(".").at(-1)?.toLowerCase() === want) ??
    usable.find((e) => programOf(e.exec).toLowerCase() === want) ??
    null
  );
}

/** Where mimeapps.list files are, most important first (MIME Applications spec). */
export function mimeappsFiles(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string[] {
  const desktops = (env.XDG_CURRENT_DESKTOP ?? "")
    .split(":")
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d !== "");
  const configHome = env.XDG_CONFIG_HOME || path.posix.join(home, ".config");
  const configDirs = (env.XDG_CONFIG_DIRS || "/etc/xdg").split(":").filter((d) => d !== "");
  const dataHome = env.XDG_DATA_HOME || path.posix.join(home, ".local", "share");
  const dataDirs = (env.XDG_DATA_DIRS || "/usr/local/share:/usr/share")
    .split(":")
    .filter((d) => d !== "");
  const dirs = [
    configHome,
    ...configDirs,
    path.posix.join(dataHome, "applications"),
    ...dataDirs.map((d) => path.posix.join(d, "applications")),
  ];
  return [
    ...dirs.flatMap((dir) => [
      ...desktops.map((d) => path.posix.join(dir, `${d}-mimeapps.list`)),
      path.posix.join(dir, "mimeapps.list"),
    ]),
    // The older name, which GLib still reads and Ubuntu still ships.
    ...dataDirs.map((d) => path.posix.join(d, "applications", "defaults.list")),
  ];
}

/** Folders with applications in them, most important first. */
export function applicationDirs(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string[] {
  const dataHome = env.XDG_DATA_HOME || path.posix.join(home, ".local", "share");
  const dataDirs = (env.XDG_DATA_DIRS || "/usr/local/share:/usr/share")
    .split(":")
    .filter((d) => d !== "");
  // Flatpak and Snap apps, for a daemon started without the login shell that adds them.
  const sandboxed = [
    path.posix.join(dataHome, "flatpak", "exports", "share"),
    "/var/lib/flatpak/exports/share",
    "/var/lib/snapd/desktop",
  ];
  return [
    ...new Set(
      [dataHome, ...dataDirs, ...sandboxed].map((d) =>
        path.posix.join(d.replace(/\/+$/, ""), "applications"),
      ),
    ),
  ];
}

/**
 * The default app for a MIME type (`inode/directory`, `x-scheme-handler/https`):
 * the first installed one the mimeapps.list files name, else the first that
 * says it handles the type.
 */
export function defaultEntry(
  mime: string,
  entries: readonly DesktopEntry[],
  mimeapps: readonly (string | null)[],
): DesktopEntry | null {
  const byId = new Map(entries.map((e) => [`${e.id}.desktop`, e]));
  for (const text of mimeapps) {
    if (text === null) continue;
    for (const id of list(parseIni(text).get("Default Applications")?.get(mime))) {
      const entry = byId.get(id);
      if (entry) return entry;
    }
  }
  return entries.find((e) => e.mimeTypes.includes(mime) && !e.terminal) ?? null;
}
