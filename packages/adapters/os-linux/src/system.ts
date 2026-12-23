import { spawn } from "node:child_process";
import { accessSync, constants, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  applicationDirs,
  type DesktopEntry,
  entryId,
  isHiddenEntry,
  parseDesktopEntry,
} from "./desktop-entries.ts";
import type { LinuxLaunch } from "./launch.ts";

/**
 * What the Linux adapter needs from the machine besides the X server:
 * files, programs on PATH, and starting apps. An interface so tests run on
 * every OS with a scripted one.
 */
export interface LinuxSystem {
  readText(file: string): string | null;
  isExecutable(file: string): boolean;
  realpath(file: string): string | null;
  /** Desktop entries, most important first. */
  scanEntries(dirs: readonly string[]): DesktopEntry[];
  /** Starts the program on its own (it outlives DeskOS); resolves with its process id. */
  start(launch: LinuxLaunch, env: NodeJS.ProcessEnv): Promise<number>;
}

/** Files bigger than this are not desktop entries anyone wrote by hand. */
const MAX_ENTRY_BYTES = 64 * 1024;
const MAX_ENTRIES = 5000;

export const realSystem: LinuxSystem = {
  readText(file) {
    try {
      if (statSync(file).size > 1024 * 1024) return null;
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  },
  isExecutable(file) {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  },
  realpath(file) {
    try {
      return realpathSync(file);
    } catch {
      return null;
    }
  },
  scanEntries(dirs) {
    const seen = new Set<string>();
    const out: DesktopEntry[] = [];
    const walk = (dir: string, sub: string, depth: number) => {
      let names: string[];
      try {
        names = readdirSync(path.posix.join(dir, sub));
      } catch {
        return;
      }
      for (const name of names.sort()) {
        if (out.length >= MAX_ENTRIES) return;
        const rel = sub === "" ? name : `${sub}/${name}`;
        const file = path.posix.join(dir, rel);
        if (!name.endsWith(".desktop")) {
          if (depth < 3 && !name.startsWith(".")) {
            try {
              if (statSync(file).isDirectory()) walk(dir, rel, depth + 1);
            } catch {
              // Gone or unreadable.
            }
          }
          continue;
        }
        const id = entryId(dir, file);
        if (seen.has(id)) continue;
        seen.add(id);
        let text: string;
        try {
          if (statSync(file).size > MAX_ENTRY_BYTES) continue;
          text = readFileSync(file, "utf8");
        } catch {
          continue;
        }
        // Hidden=true in a higher folder hides the entry everywhere below.
        if (isHiddenEntry(text)) continue;
        const entry = parseDesktopEntry(id, file, text);
        if (entry) out.push(entry);
      }
    };
    for (const dir of dirs) walk(dir, "", 0);
    return out;
  },
  start(launch, env) {
    return new Promise((resolve, reject) => {
      const child = spawn(launch.command, [...launch.args], {
        cwd: launch.cwd,
        env,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve(child.pid ?? 0);
      });
    });
  },
};

/** A program on PATH, never the current folder. */
export function which(
  system: LinuxSystem,
  command: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (command.includes("/")) return null;
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!dir.startsWith("/")) continue;
    const file = path.posix.join(dir, command);
    if (system.isExecutable(file)) return file;
  }
  return null;
}

/** Folders the applications menu reads, for the default system. */
export function entryDirs(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string[] {
  return applicationDirs(env, home);
}

const DEV_NOISE = /^(npm_|pnpm_|PNPM_|DESKOS_|VITEST|COREPACK_|INIT_CWD$|NODE_OPTIONS$|NODE_PATH$)/;
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL)/i;

/**
 * The environment apps start with: the daemon's, without what a dev shell
 * or DeskOS put there (npm variables, node_modules/.bin on PATH, API keys).
 * Display, session bus, and locale stay.
 */
export function launchEnv(env: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || DEV_NOISE.test(key) || SECRET_NAME.test(key)) continue;
    out[key] = value;
  }
  if (out.PATH !== undefined) {
    out.PATH = out.PATH.split(":")
      .filter((d) => !/(^|\/)node_modules\/\.bin\/?$/.test(d))
      .join(":");
  }
  return out;
}
