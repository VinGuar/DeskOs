import { describe, expect, it } from "vitest";
import { CODE, entry, FILES, FIREFOX } from "./fake-desk.ts";
import {
  absolutePath,
  appQuery,
  expandHome,
  planApp,
  planFolder,
  planTerminal,
  planUrl,
  TERMINALS,
  type Terminal,
  terminalKind,
  terminalOrder,
} from "./launch.ts";

const HOME = "/home/me";

function terminal(name: string, command = `/usr/bin/${name}`): Terminal {
  const kind = terminalKind(name);
  if (!kind) throw new Error(`no terminal ${name}`);
  return { kind, command };
}

describe("paths", () => {
  it("expands the home folder", () => {
    expect(expandHome("~", HOME)).toBe(HOME);
    expect(expandHome("~/notes", HOME)).toBe("/home/me/notes");
    expect(expandHome("~other/x", HOME)).toBe("~other/x");
    expect(expandHome("/tmp", HOME)).toBe("/tmp");
  });

  it("normalizes full paths and refuses relative ones", () => {
    expect(absolutePath(" ~/notes/ ", HOME)).toBe("/home/me/notes");
    expect(absolutePath("/a/./b/../c//", HOME)).toBe("/a/c");
    expect(absolutePath("/", HOME)).toBe("/");
    expect(absolutePath("notes", HOME)).toBeNull();
    expect(absolutePath("./notes", HOME)).toBeNull();
  });
});

describe("planFolder", () => {
  it("opens the folder in the default file manager, in a window of its own", () => {
    expect(planFolder("~/Work", HOME, FILES, "/usr/bin/xdg-open")).toEqual({
      ok: true,
      plan: {
        launch: { command: "nautilus", args: ["--new-window", "/home/me/Work"] },
        expect: { classes: ["org.gnome.nautilus", "nautilus"], document: "/home/me/Work" },
      },
    });
  });

  it("falls back to xdg-open, and says so when nothing can open folders", () => {
    expect(planFolder("/srv", HOME, null, "/usr/bin/xdg-open")).toEqual({
      ok: true,
      plan: {
        launch: { command: "/usr/bin/xdg-open", args: ["/srv"] },
        expect: { classes: [], document: "/srv" },
      },
    });
    expect(planFolder("/srv", HOME, null, null)).toEqual({
      ok: false,
      message: "No file manager was found to open folders with.",
    });
  });

  it("needs a full path", () => {
    expect(planFolder("Work", HOME, FILES, null)).toEqual({
      ok: false,
      message: "A folder needs a full path, like ~/notes or /home/you/notes: Work",
    });
  });
});

describe("terminals", () => {
  it("knows terminals by program name, wrappers included", () => {
    expect(terminalKind("/usr/bin/gnome-terminal.wrapper")?.name).toBe("gnome-terminal");
    expect(terminalKind("konsole")?.name).toBe("konsole");
    expect(terminalKind("/usr/bin/st")).toBeNull();
    expect(new Set(TERMINALS.map((t) => t.name)).size).toBe(TERMINALS.length);
  });

  it("tries $TERMINAL, the system's terminal, the desktop's own, then the rest", () => {
    const order = terminalOrder(
      { TERMINAL: "kitty", XDG_CURRENT_DESKTOP: "KDE" },
      "/usr/bin/xfce4-terminal.wrapper",
    ).map((t) => t.name);
    expect(order.slice(0, 4)).toEqual(["kitty", "xfce4-terminal", "konsole", "ptyxis"]);
    expect(order).toHaveLength(TERMINALS.length);
    expect(terminalOrder({ TERMINAL: "st" }, null).map((t) => t.name)).toEqual(
      TERMINALS.map((t) => t.name),
    );
  });

  it("starts the terminal in the folder, by flag and by working directory", () => {
    expect(planTerminal("~/code", HOME, terminal("gnome-terminal"))).toEqual({
      ok: true,
      plan: {
        launch: {
          command: "/usr/bin/gnome-terminal",
          args: ["--window", "--working-directory=/home/me/code"],
          cwd: "/home/me/code",
        },
        expect: { classes: ["gnome-terminal-server", "gnome-terminal"] },
      },
    });
    const kitty = planTerminal("/srv", HOME, terminal("kitty"));
    expect(kitty.ok && kitty.plan.launch.args).toEqual(["--directory", "/srv"]);
    const xterm = planTerminal("/srv", HOME, terminal("xterm"));
    expect(xterm.ok && xterm.plan.launch).toEqual({
      command: "/usr/bin/xterm",
      args: [],
      cwd: "/srv",
    });
  });

  it("needs a full path and a terminal", () => {
    expect(planTerminal("code", HOME, terminal("xterm"))).toMatchObject({
      ok: false,
      message: "A terminal needs a full path to start in, like ~/code: code",
    });
    expect(planTerminal("~", HOME, null)).toEqual({
      ok: false,
      message: "No terminal was found. Install one DeskOS knows, like gnome-terminal or konsole.",
    });
  });
});

describe("planUrl", () => {
  const chrome = entry({
    id: "google-chrome",
    name: "Google Chrome",
    exec: ["/usr/bin/google-chrome-stable", "%U"],
    startupWMClass: "Google-chrome",
  });
  const flatpakFirefox = entry({
    id: "org.mozilla.firefox",
    name: "Firefox",
    exec: [
      "/usr/bin/flatpak",
      "run",
      "--command=firefox",
      "org.mozilla.firefox",
      "@@u",
      "%u",
      "@@",
    ],
  });
  const epiphany = entry({ id: "org.gnome.Epiphany", name: "Web", exec: ["epiphany", "%U"] });

  it("asks Chromium and Firefox browsers for a new window", () => {
    const c = planUrl("https://x.test", chrome, null);
    expect(c.ok && c.plan.launch).toEqual({
      command: "/usr/bin/google-chrome-stable",
      args: ["--new-window", "https://x.test/"],
    });
    expect(c.ok && c.plan.expect).toEqual({ classes: ["google-chrome", "google-chrome-stable"] });
    const f = planUrl("http://x.test/a b", FIREFOX, null);
    expect(f.ok && f.plan.launch.args).toEqual(["-new-window", "http://x.test/a%20b"]);
  });

  it("puts the flag outside Flatpak's markers", () => {
    const r = planUrl("https://x.test", flatpakFirefox, null);
    expect(r.ok && r.plan.launch.args).toEqual([
      "run",
      "--command=firefox",
      "org.mozilla.firefox",
      "-new-window",
      "@@u",
      "https://x.test/",
      "@@",
    ]);
  });

  it("lets other browsers decide", () => {
    const r = planUrl("https://x.test", epiphany, null);
    expect(r.ok && r.plan.launch.args).toEqual(["https://x.test/"]);
  });

  it("finds the page wherever Exec puts it", () => {
    const bare = entry({ id: "chromium", name: "Chromium", exec: ["chromium"] });
    const b = planUrl("https://x.test", bare, null);
    expect(b.ok && b.plan.launch.args).toEqual(["--new-window", "https://x.test/"]);
    const app = entry({ id: "chromium", name: "Chromium", exec: ["chromium", "--app=%u"] });
    const a = planUrl("https://x.test", app, null);
    expect(a.ok && a.plan.launch.args).toEqual(["--app=https://x.test/", "--new-window"]);
  });

  it("falls back to xdg-open", () => {
    expect(planUrl("https://x.test", null, "/usr/bin/xdg-open")).toEqual({
      ok: true,
      plan: {
        launch: { command: "/usr/bin/xdg-open", args: ["https://x.test/"] },
        expect: { classes: [] },
      },
    });
    expect(planUrl("https://x.test", null, null)).toEqual({
      ok: false,
      message: "No web browser was found.",
    });
  });

  it("opens web pages only", () => {
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "not a url", "ftp://x.test"]) {
      expect(planUrl(url, chrome, "/usr/bin/xdg-open"), url).toEqual({
        ok: false,
        message: `Not a web address: ${url}`,
      });
    }
  });
});

describe("apps", () => {
  it("reads what the mode asks for", () => {
    expect(appQuery(" code ", HOME)).toBe("code");
    expect(appQuery("Visual Studio Code", HOME)).toBe("Visual Studio Code");
    expect(appQuery("~/bin/tool", HOME)).toBe("/home/me/bin/tool");
    expect(appQuery("/opt/app/run", HOME)).toBe("/opt/app/run");
    expect(appQuery("bin/tool", HOME)).toBeNull();
    expect(appQuery("  ", HOME)).toBeNull();
  });

  it("starts an app from its entry, with the file", () => {
    expect(planApp("code", "~/notes/plan.md", HOME, { entry: CODE })).toEqual({
      ok: true,
      plan: {
        launch: { command: "/usr/share/code/code", args: ["/home/me/notes/plan.md"] },
        expect: { classes: ["code"], document: "/home/me/notes/plan.md" },
      },
    });
    expect(planApp("code", undefined, HOME, { entry: CODE })).toEqual({
      ok: true,
      plan: {
        launch: { command: "/usr/share/code/code", args: [] },
        expect: { classes: ["code"] },
      },
    });
  });

  it("starts a program by path", () => {
    expect(planApp("/opt/Tool/Tool", "/srv/a.txt", HOME, { command: "/opt/Tool/Tool" })).toEqual({
      ok: true,
      plan: {
        launch: { command: "/opt/Tool/Tool", args: ["/srv/a.txt"] },
        expect: { classes: ["tool"], document: "/srv/a.txt" },
      },
    });
  });

  it("says what went wrong", () => {
    expect(planApp("Photoshop", undefined, HOME, null)).toEqual({
      ok: false,
      message:
        "Photoshop was not found. Use its name from the applications menu, like Visual Studio Code, a command like code, or the full path to the program.",
    });
    expect(planApp("code", "plan.md", HOME, { entry: CODE })).toEqual({
      ok: false,
      message: "A file needs a full path, like ~/notes/plan.md: plan.md",
    });
    const htop = entry({ id: "htop", name: "Htop", exec: ["htop"], terminal: true });
    expect(planApp("htop", undefined, HOME, { entry: htop })).toEqual({
      ok: false,
      message: "Htop runs in a terminal. Open a terminal in the mode and start it there.",
    });
  });
});
