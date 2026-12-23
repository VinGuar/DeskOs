import { describe, expect, it } from "vitest";
import {
  absolutePath,
  appQuery,
  expandHome,
  FINDER,
  planApp,
  planFolder,
  planTerminal,
  planUrl,
  samePath,
  TERMINAL,
} from "./launch.ts";
import type { AppInfo } from "./protocol.ts";

const HOME = "/Users/me";

const chrome: AppInfo = {
  path: "/Applications/Google Chrome.app",
  bundleId: "com.google.Chrome",
  name: "Google Chrome",
};
const firefox: AppInfo = {
  path: "/Applications/Firefox.app",
  bundleId: "org.mozilla.firefox",
  name: "Firefox",
};
const safari: AppInfo = {
  path: "/Applications/Safari.app",
  bundleId: "com.apple.Safari",
  name: "Safari",
};
const code: AppInfo = {
  path: "/Applications/Visual Studio Code.app",
  bundleId: "com.microsoft.VSCode",
  name: "Code",
};

describe("paths", () => {
  it("expands ~ to the home folder", () => {
    expect(expandHome("~", HOME)).toBe(HOME);
    expect(expandHome("~/code", HOME)).toBe("/Users/me/code");
    expect(expandHome("~other/code", HOME)).toBe("~other/code");
    expect(expandHome("/tmp", HOME)).toBe("/tmp");
  });

  it("normalizes full paths and refuses relative ones", () => {
    expect(absolutePath(" ~/code/../notes/ ", HOME)).toBe("/Users/me/notes");
    expect(absolutePath("/Volumes/Work//a/", HOME)).toBe("/Volumes/Work/a");
    expect(absolutePath("/", HOME)).toBe("/");
    expect(absolutePath("notes", HOME)).toBeNull();
    expect(absolutePath("./notes", HOME)).toBeNull();
    expect(absolutePath("", HOME)).toBeNull();
  });

  it("compares paths the way a Mac volume does, ignoring case", () => {
    expect(samePath("/Users/me/Notes", "/users/ME/notes/")).toBe(true);
    expect(samePath("/Users/me/notes", "/Users/me/notes2")).toBe(false);
    expect(samePath("/", "/")).toBe(true);
  });
});

describe("planFolder", () => {
  it("opens the folder in Finder and waits for a window on it", () => {
    expect(planFolder("~/Work/", HOME)).toEqual({
      ok: true,
      plan: {
        launch: { app: FINDER.path, files: ["/Users/me/Work"] },
        expect: { bundleIds: ["com.apple.finder"], document: "/Users/me/Work" },
      },
    });
  });

  it("needs a full path", () => {
    expect(planFolder("Work", HOME)).toEqual({
      ok: false,
      message: "A folder needs a full path, like ~/notes or /Users/you/notes: Work",
    });
  });
});

describe("planTerminal", () => {
  it("gives Terminal the folder, which opens a new window there", () => {
    expect(planTerminal("~/code", HOME)).toEqual({
      ok: true,
      plan: {
        launch: { app: TERMINAL.path, files: ["/Users/me/code"] },
        expect: { bundleIds: ["com.apple.terminal"] },
      },
    });
  });

  it("needs a full path", () => {
    expect(planTerminal("code", HOME)).toMatchObject({
      ok: false,
      message: "A terminal needs a full path to start in, like ~/code: code",
    });
  });
});

describe("planUrl", () => {
  it("asks Chromium and Firefox browsers for a new window", () => {
    expect(planUrl("https://example.com/a?b=1", chrome)).toEqual({
      ok: true,
      plan: {
        launch: {
          app: chrome.path,
          args: ["--new-window", "https://example.com/a?b=1"],
          newInstance: true,
        },
        expect: { bundleIds: ["com.google.chrome"] },
      },
    });
    expect(planUrl("http://localhost:3000", firefox)).toEqual({
      ok: true,
      plan: {
        launch: {
          app: firefox.path,
          args: ["-new-window", "http://localhost:3000/"],
          newInstance: true,
        },
        expect: { bundleIds: ["org.mozilla.firefox"] },
      },
    });
  });

  it("lets other browsers decide between a tab and a window", () => {
    expect(planUrl("https://example.com", safari)).toEqual({
      ok: true,
      plan: {
        launch: { app: safari.path, url: "https://example.com/" },
        expect: { bundleIds: ["com.apple.safari"] },
      },
    });
  });

  it("leaves it to macOS when the default browser is unknown", () => {
    expect(planUrl("https://example.com/a b", null)).toEqual({
      ok: true,
      plan: { launch: { url: "https://example.com/a%20b" }, expect: { bundleIds: [] } },
    });
  });

  it("opens web addresses only", () => {
    for (const url of ["example.com", "file:///etc/passwd", "javascript:alert(1)", ""]) {
      expect(planUrl(url, chrome), url).toEqual({
        ok: false,
        message: `Not a web address: ${url}`,
      });
    }
  });
});

describe("appQuery", () => {
  it("asks by name, bundle id, or full path", () => {
    expect(appQuery(" Visual Studio Code ", HOME)).toBe("Visual Studio Code");
    expect(appQuery("com.microsoft.VSCode", HOME)).toBe("com.microsoft.VSCode");
    expect(appQuery("~/Applications/Tool.app/", HOME)).toBe("/Users/me/Applications/Tool.app");
    expect(appQuery("/Applications/Xcode.app", HOME)).toBe("/Applications/Xcode.app");
  });

  it("cannot ask for a relative path or nothing", () => {
    expect(appQuery("Apps/Tool.app", HOME)).toBeNull();
    expect(appQuery("  ", HOME)).toBeNull();
  });
});

describe("planApp", () => {
  it("starts the app, or opens a file with it and waits for the window showing it", () => {
    expect(planApp("code", undefined, HOME, code)).toEqual({
      ok: true,
      plan: { launch: { app: code.path }, expect: { bundleIds: ["com.microsoft.vscode"] } },
    });
    expect(planApp("code", "~/notes/plan.md", HOME, code)).toEqual({
      ok: true,
      plan: {
        launch: { app: code.path, files: ["/Users/me/notes/plan.md"] },
        expect: { bundleIds: ["com.microsoft.vscode"], document: "/Users/me/notes/plan.md" },
      },
    });
  });

  it("waits for any new window when the app has no bundle id", () => {
    const bare = { path: "/Users/me/bin/Tool.app", bundleId: "", name: "Tool" };
    expect(planApp("~/bin/Tool.app", undefined, HOME, bare)).toMatchObject({
      ok: true,
      plan: { expect: { bundleIds: [] } },
    });
  });

  it("says how to name an app it cannot find, and needs full file paths", () => {
    expect(planApp("Nope", undefined, HOME, null)).toEqual({
      ok: false,
      message:
        "Nope was not found. Use its name as it appears in Applications, like Visual Studio Code, or the full path to the app.",
    });
    expect(planApp("code", "plan.md", HOME, code)).toEqual({
      ok: false,
      message: "A file needs a full path, like ~/notes/plan.md: plan.md",
    });
  });
});
