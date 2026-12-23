import { describe, expect, it } from "vitest";
import {
  applicationDirs,
  classesOf,
  type DesktopEntry,
  defaultEntry,
  entryId,
  expandExec,
  findEntry,
  isHiddenEntry,
  mimeappsFiles,
  parseDesktopEntry,
  parseIni,
  programOf,
  splitExec,
  unescapeValue,
} from "./desktop-entries.ts";
import { CODE, entry, FILES, FIREFOX } from "./fake-desk.ts";

const CODE_FILE = `[Desktop Entry]
Name=Visual Studio Code
Comment=Code Editing. Redefined.
GenericName=Text Editor
Exec=/usr/share/code/code %F
Icon=vscode
Type=Application
StartupNotify=false
StartupWMClass=Code
Categories=TextEditor;Development;IDE;
MimeType=application/x-code-workspace;

[Desktop Action new-empty-window]
Name=New Empty Window
Exec=/usr/share/code/code --new-window %F
`;

describe("parseIni", () => {
  it("reads groups and keys, the first of a repeated one winning", () => {
    const groups = parseIni("# top\n[A]\nk=1\nk=2\n x = y=z \n[B]\nj=3\n[A]\nk=9\n");
    expect(groups.get("A")).toEqual(
      new Map([
        ["k", "1"],
        ["x", "y=z"],
      ]),
    );
    expect(groups.get("B")?.get("j")).toBe("3");
  });

  it("ignores lines outside a group and lines without a key", () => {
    expect(parseIni("k=v\n[G]\n=v\nnoequals\r\nok=1\r\n").get("G")).toEqual(new Map([["ok", "1"]]));
  });
});

describe("unescapeValue", () => {
  it("knows the spec's escapes", () => {
    expect(unescapeValue("a\\sb\\nc\\td\\re\\\\f\\x")).toBe("a b\nc\td\re\\f\\x");
  });
});

describe("splitExec", () => {
  it("splits on spaces and keeps quoted arguments whole", () => {
    expect(splitExec('/opt/My App/run "--title=My App" %U')).toEqual([
      "/opt/My",
      "App/run",
      "--title=My App",
      "%U",
    ]);
    expect(splitExec('"/opt/My App/run"  -x\t%f')).toEqual(["/opt/My App/run", "-x", "%f"]);
  });

  it("unescapes inside quotes and keeps empty quoted arguments", () => {
    expect(splitExec('sh -c "echo \\"hi\\" \\$HOME \\\\ \\`x\\`" ""')).toEqual([
      "sh",
      "-c",
      'echo "hi" $HOME \\ `x`',
      "",
    ]);
  });

  it("refuses an unclosed quote", () => {
    expect(splitExec('code "unclosed')).toBeNull();
    expect(splitExec("")).toEqual([]);
  });
});

describe("parseDesktopEntry", () => {
  it("reads an application entry", () => {
    expect(parseDesktopEntry("code", "/usr/share/applications/code.desktop", CODE_FILE)).toEqual({
      id: "code",
      file: "/usr/share/applications/code.desktop",
      name: "Visual Studio Code",
      exec: ["/usr/share/code/code", "%F"],
      icon: "vscode",
      startupWMClass: "Code",
      mimeTypes: ["application/x-code-workspace"],
      terminal: false,
      noDisplay: false,
    });
  });

  it("refuses links, hidden entries, and entries without a name or a usable Exec", () => {
    const base = "[Desktop Entry]\nName=X\nExec=x\n";
    expect(parseDesktopEntry("a", "/a", `${base}Type=Link\n`)).toBeNull();
    expect(parseDesktopEntry("a", "/a", `${base}Type=Application\nHidden=true\n`)).toBeNull();
    expect(parseDesktopEntry("a", "/a", "[Desktop Entry]\nType=Application\nExec=x\n")).toBeNull();
    expect(parseDesktopEntry("a", "/a", "[Desktop Entry]\nType=Application\nName=X\n")).toBeNull();
    expect(
      parseDesktopEntry("a", "/a", '[Desktop Entry]\nType=Application\nName=X\nExec="x\n'),
    ).toBeNull();
    expect(parseDesktopEntry("a", "/a", "[Other]\nType=Application\nName=X\nExec=x\n")).toBeNull();
  });

  it("marks terminal and menu-hidden apps", () => {
    const e = parseDesktopEntry(
      "htop",
      "/htop.desktop",
      "[Desktop Entry]\nType=Application\nName=Htop\nExec=htop\nTerminal=true\nNoDisplay=true\n",
    );
    expect(e).toMatchObject({ terminal: true, noDisplay: true });
    expect(isHiddenEntry("[Desktop Entry]\nHidden=true\n")).toBe(true);
    expect(isHiddenEntry("[Desktop Entry]\nHidden=false\n")).toBe(false);
  });
});

describe("entryId", () => {
  it("turns subfolders into dashes", () => {
    expect(entryId("/usr/share/applications", "/usr/share/applications/kde4/konsole.desktop")).toBe(
      "kde4-konsole",
    );
    expect(entryId("/usr/share/applications", "/usr/share/applications/firefox.desktop")).toBe(
      "firefox",
    );
  });
});

describe("expandExec", () => {
  const app = (exec: string[], over: Partial<DesktopEntry> = {}) =>
    entry({ id: "app", name: "App", exec, ...over });

  it("puts targets where the field codes are", () => {
    expect(expandExec(app(["app", "%F"]), ["/a", "/b"])).toEqual(["app", "/a", "/b"]);
    expect(expandExec(app(["app", "%U"]), ["/a"])).toEqual(["app", "/a"]);
    expect(expandExec(app(["app", "%f"]), ["/a", "/b"])).toEqual(["app", "/a"]);
    expect(expandExec(app(["app", "--file=%f"]), ["/a"])).toEqual(["app", "--file=/a"]);
    expect(expandExec(app(["app", "%U"]))).toEqual(["app"]);
  });

  it("fills in the icon, name, and file, and drops deprecated codes", () => {
    const exec = ["app", "%i", "--name=%c", "%k", "%d", "%D", "%n", "%N", "%v", "%m", "100%%"];
    expect(expandExec(app(exec, { icon: "app-icon" }))).toEqual([
      "app",
      "--icon",
      "app-icon",
      "--name=App",
      "/usr/share/applications/app.desktop",
      "100%",
    ]);
    expect(expandExec(app(["app", "%i"]))).toEqual(["app"]);
  });

  it("appends targets when Exec has no code for them", () => {
    expect(expandExec(app(["app", "--new-window"]), ["/a"])).toEqual(["app", "--new-window", "/a"]);
  });
});

describe("programOf", () => {
  it("finds the program past wrappers, variables, and flags", () => {
    expect(programOf(["/usr/share/code/code", "%F"])).toBe("code");
    expect(
      programOf([
        "env",
        "BAMF_DESKTOP_FILE_HINT=/var/lib/snapd/desktop/applications/firefox_firefox.desktop",
        "/snap/bin/firefox",
        "%u",
      ]),
    ).toBe("firefox");
    expect(programOf(["nice", "-n", "5", "blender"])).toBe("blender");
    expect(programOf(["sh", "-c", "x"])).toBe("x");
  });

  it("names Flatpak apps by their id", () => {
    expect(
      programOf([
        "/usr/bin/flatpak",
        "run",
        "--branch=stable",
        "--arch=x86_64",
        "--command=obsidian",
        "md.obsidian.Obsidian",
        "@@u",
        "%U",
        "@@",
      ]),
    ).toBe("md.obsidian.Obsidian");
    expect(programOf(["flatpak", "list"])).toBe("flatpak");
    expect(programOf([])).toBe("");
  });
});

describe("classesOf", () => {
  it("lists the window classes an entry's windows may have", () => {
    expect(classesOf(CODE)).toEqual(["code"]);
    expect(classesOf(FILES)).toEqual(["org.gnome.nautilus", "nautilus"]);
    expect(
      classesOf(
        entry({
          id: "md.obsidian.Obsidian",
          exec: ["flatpak", "run", "md.obsidian.Obsidian"],
          startupWMClass: "obsidian",
        }),
      ),
    ).toEqual(["obsidian", "md.obsidian.obsidian"]);
  });
});

describe("findEntry", () => {
  const term = entry({ id: "htop", name: "Htop", exec: ["htop"], terminal: true });
  const entries = [CODE, FILES, FIREFOX, term];

  it("finds by id, menu name, the end of a reverse-DNS id, or program, ignoring case", () => {
    expect(findEntry(entries, "code")).toBe(CODE);
    expect(findEntry(entries, "Visual Studio Code")).toBe(CODE);
    expect(findEntry(entries, "visual studio code")).toBe(CODE);
    expect(findEntry(entries, "org.gnome.Nautilus.desktop")).toBe(FILES);
    expect(findEntry(entries, "Files")).toBe(FILES);
    expect(findEntry(entries, "nautilus")).toBe(FILES);
    expect(findEntry(entries, "firefox")).toBe(FIREFOX);
  });

  it("finds nothing for blanks, unknowns, and terminal apps", () => {
    expect(findEntry(entries, "  ")).toBeNull();
    expect(findEntry(entries, "photoshop")).toBeNull();
    expect(findEntry(entries, "htop")).toBeNull();
  });

  it("lets an earlier folder's entry win", () => {
    const mine = entry({ id: "code", name: "Code (mine)", exec: ["/home/me/code"] });
    expect(findEntry([mine, CODE], "code")).toBe(mine);
  });
});

describe("where entries and defaults live", () => {
  it("looks in the data folders, the home one first, then Flatpak and Snap", () => {
    expect(applicationDirs({}, "/home/me")).toEqual([
      "/home/me/.local/share/applications",
      "/usr/local/share/applications",
      "/usr/share/applications",
      "/home/me/.local/share/flatpak/exports/share/applications",
      "/var/lib/flatpak/exports/share/applications",
      "/var/lib/snapd/desktop/applications",
    ]);
    expect(
      applicationDirs(
        { XDG_DATA_HOME: "/data", XDG_DATA_DIRS: "/a/:/var/lib/snapd/desktop:" },
        "/home/me",
      ),
    ).toEqual([
      "/data/applications",
      "/a/applications",
      "/var/lib/snapd/desktop/applications",
      "/data/flatpak/exports/share/applications",
      "/var/lib/flatpak/exports/share/applications",
    ]);
  });

  it("reads mimeapps.list files in the spec's order, desktop-specific ones first", () => {
    expect(mimeappsFiles({ XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }, "/home/me")).toEqual([
      "/home/me/.config/ubuntu-mimeapps.list",
      "/home/me/.config/gnome-mimeapps.list",
      "/home/me/.config/mimeapps.list",
      "/etc/xdg/ubuntu-mimeapps.list",
      "/etc/xdg/gnome-mimeapps.list",
      "/etc/xdg/mimeapps.list",
      "/home/me/.local/share/applications/ubuntu-mimeapps.list",
      "/home/me/.local/share/applications/gnome-mimeapps.list",
      "/home/me/.local/share/applications/mimeapps.list",
      "/usr/local/share/applications/ubuntu-mimeapps.list",
      "/usr/local/share/applications/gnome-mimeapps.list",
      "/usr/local/share/applications/mimeapps.list",
      "/usr/share/applications/ubuntu-mimeapps.list",
      "/usr/share/applications/gnome-mimeapps.list",
      "/usr/share/applications/mimeapps.list",
      "/usr/local/share/applications/defaults.list",
      "/usr/share/applications/defaults.list",
    ]);
  });
});

describe("defaultEntry", () => {
  const chromium = entry({
    id: "chromium",
    name: "Chromium",
    exec: ["chromium", "%U"],
    mimeTypes: ["x-scheme-handler/https"],
  });
  const entries = [CODE, FILES, chromium, FIREFOX];

  it("takes the first installed app a mimeapps.list names", () => {
    const user =
      "[Default Applications]\nx-scheme-handler/https=missing.desktop;firefox.desktop;\n";
    const system = "[Default Applications]\nx-scheme-handler/https=chromium.desktop\n";
    expect(defaultEntry("x-scheme-handler/https", entries, [null, user, system])).toBe(FIREFOX);
    expect(defaultEntry("x-scheme-handler/https", entries, [system, user])).toBe(chromium);
  });

  it("falls back to the first app that says it handles the type", () => {
    expect(defaultEntry("x-scheme-handler/https", entries, [])).toBe(chromium);
    expect(defaultEntry("inode/directory", entries, ["[Added Associations]\n"])).toBe(FILES);
    expect(defaultEntry("image/png", entries, [])).toBeNull();
  });
});
