import path from "node:path";
import type { AppInfo } from "./protocol.ts";

/**
 * What to start for each kind of thing a mode opens, and which app's window
 * to wait for. Pure: the adapter asks the helper for app paths first.
 */

export const FINDER = {
  path: "/System/Library/CoreServices/Finder.app",
  bundleId: "com.apple.finder",
} as const;

export const TERMINAL = {
  path: "/System/Applications/Utilities/Terminal.app",
  bundleId: "com.apple.terminal",
} as const;

/** The window a launch should produce. */
export interface Expect {
  /** Lower-case bundle ids. Empty: whichever app macOS picks (the launch says which). */
  readonly bundleIds: readonly string[];
  /** The file or folder the window shows. */
  readonly document?: string;
}

/** One NSWorkspace call: an app, things to open with it, or both. */
export interface MacLaunch {
  readonly app?: string;
  readonly files?: readonly string[];
  readonly url?: string;
  /** Only reach a new instance of the app (newInstance). */
  readonly args?: readonly string[];
  readonly newInstance?: boolean;
}

export interface LaunchPlan {
  readonly launch: MacLaunch;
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

/** Mac volumes ignore case unless formatted otherwise; so does this. */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p).toLowerCase();
  return norm(a) === norm(b);
}

export function planFolder(folder: string, home: string): PlanResult {
  const p = absolutePath(folder, home);
  if (p === null) {
    return {
      ok: false,
      message: `A folder needs a full path, like ~/notes or /Users/you/notes: ${folder}`,
    };
  }
  return {
    ok: true,
    plan: {
      launch: { app: FINDER.path, files: [p] },
      expect: { bundleIds: [FINDER.bundleId], document: p },
    },
  };
}

/** Terminal opens a new window in a folder it is given. */
export function planTerminal(cwd: string, home: string): PlanResult {
  const p = absolutePath(cwd, home);
  if (p === null) {
    return { ok: false, message: `A terminal needs a full path to start in, like ~/code: ${cwd}` };
  }
  return {
    ok: true,
    plan: {
      launch: { app: TERMINAL.path, files: [p] },
      expect: { bundleIds: [TERMINAL.bundleId] },
    },
  };
}

/** Browsers that open a new window for a page when asked on the command line. */
const CHROMIUM = new Set([
  "com.google.chrome",
  "com.google.chrome.beta",
  "com.google.chrome.dev",
  "com.google.chrome.canary",
  "com.microsoft.edgemac",
  "com.microsoft.edgemac.beta",
  "com.microsoft.edgemac.dev",
  "com.microsoft.edgemac.canary",
  "com.brave.browser",
  "com.brave.browser.beta",
  "com.brave.browser.nightly",
  "org.chromium.chromium",
  "com.vivaldi.vivaldi",
  "com.operasoftware.opera",
]);
const FIREFOX = new Set([
  "org.mozilla.firefox",
  "org.mozilla.firefoxdeveloperedition",
  "org.mozilla.nightly",
]);

/**
 * A page in the default browser, in a new window where the browser takes
 * the request (Chromium and Firefox families); others (Safari) decide
 * between a tab and a window themselves.
 */
export function planUrl(url: string, browser: AppInfo | null): PlanResult {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, message: `Not a web address: ${url}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: `Not a web address: ${url}` };
  }
  // As the URL parser writes it: NSURL refuses some addresses people type (spaces).
  const href = parsed.href;
  if (browser === null || browser.bundleId === "") {
    return { ok: true, plan: { launch: { url: href }, expect: { bundleIds: [] } } };
  }
  const id = browser.bundleId.toLowerCase();
  const expect = { bundleIds: [id] };
  if (CHROMIUM.has(id)) {
    return {
      ok: true,
      plan: {
        launch: { app: browser.path, args: ["--new-window", href], newInstance: true },
        expect,
      },
    };
  }
  if (FIREFOX.has(id)) {
    return {
      ok: true,
      plan: {
        launch: { app: browser.path, args: ["-new-window", href], newInstance: true },
        expect,
      },
    };
  }
  return { ok: true, plan: { launch: { app: browser.path, url: href }, expect } };
}

/**
 * What to ask the helper for: a name as in Applications, a bundle id, or a
 * full path to the .app. Null when it cannot be any of those.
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
  found: AppInfo | null,
): PlanResult {
  if (found === null) {
    return {
      ok: false,
      message: `${app} was not found. Use its name as it appears in Applications, like Visual Studio Code, or the full path to the app.`,
    };
  }
  const bundleIds = found.bundleId === "" ? [] : [found.bundleId.toLowerCase()];
  if (file === undefined) {
    return { ok: true, plan: { launch: { app: found.path }, expect: { bundleIds } } };
  }
  const p = absolutePath(file, home);
  if (p === null) {
    return { ok: false, message: `A file needs a full path, like ~/notes/plan.md: ${file}` };
  }
  return {
    ok: true,
    plan: { launch: { app: found.path, files: [p] }, expect: { bundleIds, document: p } },
  };
}
