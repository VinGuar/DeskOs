import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  exeFromCommand,
  expandHome,
  isAbsoluteWindowsPath,
  joinArgs,
  newWindowFlag,
  normalizeFolder,
  planApp,
  planFolder,
  planTerminal,
  planUrl,
  processName,
  quoteArg,
  sameFolder,
} from "./launch.ts";
import type { RawApp } from "./protocol.ts";

/** How CommandLineToArgvW and the C runtime read a command line back. */
function parseCommandLine(cmd: string): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < cmd.length) {
    while (cmd[i] === " " || cmd[i] === "\t") i++;
    if (i >= cmd.length) break;
    let arg = "";
    let quoted = false;
    while (i < cmd.length) {
      const c = cmd[i];
      if (c === "\\") {
        let n = 0;
        while (cmd[i] === "\\") {
          n++;
          i++;
        }
        if (cmd[i] === '"') {
          arg += "\\".repeat(Math.floor(n / 2));
          if (n % 2 === 1) {
            arg += '"';
            i++;
          }
        } else {
          arg += "\\".repeat(n);
        }
        continue;
      }
      if (c === '"') {
        quoted = !quoted;
        i++;
        continue;
      }
      if (!quoted && (c === " " || c === "\t")) break;
      arg += c;
      i++;
    }
    args.push(arg);
  }
  return args;
}

const HOME = "C:\\Users\\me";

describe("quoteArg", () => {
  it("quotes only when it has to", () => {
    expect(quoteArg("plain")).toBe("plain");
    expect(quoteArg("C:\\a\\b")).toBe("C:\\a\\b");
    expect(quoteArg("")).toBe('""');
    expect(quoteArg("C:\\My Files\\")).toBe('"C:\\My Files\\\\"');
    expect(quoteArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(joinArgs(["--new-window", "https://x.test/a b"])).toBe(
      '--new-window "https://x.test/a b"',
    );
  });

  it("reads back as the same arguments, whatever they hold", () => {
    const text = fc.string({
      unit: fc.constantFrom("a", "b", " ", "\t", "\\", '"', "\u00e9", ";", "&"),
      maxLength: 10,
    });
    fc.assert(
      fc.property(fc.array(text, { maxLength: 4 }), (args) => {
        expect(parseCommandLine(joinArgs(args))).toEqual(args);
      }),
    );
  });
});

describe("exeFromCommand", () => {
  it("finds the program in a registry open command", () => {
    expect(
      exeFromCommand(
        '"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --single-argument %1',
      ),
    ).toBe("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe");
    expect(exeFromCommand('C:\\Program Files\\Mozilla Firefox\\firefox.exe -osint -url "%1"')).toBe(
      "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
    );
    expect(exeFromCommand("C:\\b.exe")).toBe("C:\\b.exe");
    expect(exeFromCommand('"')).toBeNull();
    expect(exeFromCommand("rundll32 url.dll")).toBeNull();
  });
});

describe("paths", () => {
  it("accepts full and network paths only", () => {
    expect(isAbsoluteWindowsPath("C:\\x")).toBe(true);
    expect(isAbsoluteWindowsPath("d:/x")).toBe(true);
    expect(isAbsoluteWindowsPath("\\\\server\\share\\x")).toBe(true);
    for (const p of ["x", ".\\x", "\\x", "C:x", "/e,C:\\", "-x", "\\\\server"]) {
      expect(isAbsoluteWindowsPath(p), p).toBe(false);
    }
  });

  it("expands ~ and compares folders however they are spelled", () => {
    expect(expandHome("~", HOME)).toBe(HOME);
    expect(expandHome("~/notes", HOME)).toBe("C:\\Users\\me\\notes");
    expect(expandHome(" ~\\a\\b ", HOME)).toBe("C:\\Users\\me\\a\\b");
    expect(expandHome("~me", HOME)).toBe("~me");
    expect(normalizeFolder("C:/a/b/")).toBe("C:\\a\\b");
    expect(normalizeFolder("C:\\")).toBe("C:\\");
    expect(sameFolder("C:\\Users\\Me\\Notes\\", "c:/users/me/notes")).toBe(true);
    expect(sameFolder("C:\\a", "C:\\ab")).toBe(false);
  });

  it("names processes and browser flags", () => {
    expect(processName("C:\\x\\Code.exe")).toBe("code");
    expect(processName("wt")).toBe("wt");
    expect(newWindowFlag("C:\\x\\chrome.exe")).toBe("--new-window");
    expect(newWindowFlag("msedge.exe")).toBe("--new-window");
    expect(newWindowFlag("C:\\x\\firefox.exe")).toBe("-new-window");
    expect(newWindowFlag("C:\\x\\iexplore.exe")).toBeNull();
  });
});

describe("planFolder", () => {
  it("opens a new File Explorer window on the folder", () => {
    expect(planFolder("~\\Documents\\", HOME)).toEqual({
      ok: true,
      plan: {
        file: "explorer.exe",
        args: ["C:\\Users\\me\\Documents"],
        expect: { processes: ["explorer"], folder: "C:\\Users\\me\\Documents" },
      },
    });
  });

  it("refuses relative paths, which explorer.exe could read as switches", () => {
    expect(planFolder("/e,C:\\Windows", HOME)).toMatchObject({ ok: false });
    expect(planFolder("notes", HOME)).toEqual({
      ok: false,
      message: "A folder needs a full path, like C:\\Users\\you\\notes: notes",
    });
  });
});

describe("planUrl", () => {
  const edge = {
    progId: "MSEdgeHTM",
    command:
      '"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --single-argument %1',
  };

  it("asks the default browser for a new window, which can be placed", () => {
    expect(planUrl("https://example.com/a b", edge)).toEqual({
      ok: true,
      plan: {
        file: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        args: ["--new-window", "https://example.com/a%20b"],
        expect: { processes: ["msedge"] },
      },
    });
    const firefox = { progId: "FirefoxURL", command: "C:\\Firefox\\firefox.exe -osint -url %1" };
    expect(planUrl("http://x.test", firefox)).toMatchObject({
      ok: true,
      plan: { args: ["-new-window", "http://x.test/"], expect: { processes: ["firefox"] } },
    });
  });

  it("hands an unknown browser the address and takes any new window", () => {
    expect(planUrl("https://x.test", { progId: "Odd", command: "C:\\odd\\odd.exe %1" })).toEqual({
      ok: true,
      plan: { file: "https://x.test/", args: [], expect: { processes: [] } },
    });
    expect(planUrl("https://x.test", null)).toMatchObject({
      ok: true,
      plan: { file: "https://x.test/" },
    });
  });

  it("opens web addresses only, so nothing reaches a command line as a flag", () => {
    expect(planUrl("--gpu-launcher=calc", edge)).toEqual({
      ok: false,
      message: "Not a web address: --gpu-launcher=calc",
    });
    expect(planUrl("file:///C:/x", edge)).toMatchObject({ ok: false });
    expect(planUrl("javascript:alert(1)", edge)).toMatchObject({ ok: false });
  });

  it("starts a packaged browser by name", () => {
    const packaged = {
      progId: "P",
      command: '"C:\\Program Files\\WindowsApps\\B_1\\brave.exe" %1',
    };
    expect(planUrl("https://x.test", packaged)).toMatchObject({
      ok: true,
      plan: { file: "brave.exe" },
    });
  });
});

describe("planTerminal", () => {
  it("uses Windows Terminal in a new window when there is one", () => {
    expect(planTerminal("~\\code;x", HOME, "C:\\Program Files\\WindowsApps\\T_1\\wt.exe")).toEqual({
      ok: true,
      plan: {
        file: "wt.exe",
        args: ["-w", "new", "-d", "C:\\Users\\me\\code\\;x"],
        expect: { processes: ["windowsterminal"] },
      },
    });
  });

  it("falls back to Windows PowerShell in the folder", () => {
    expect(planTerminal("D:\\work", HOME, null)).toEqual({
      ok: true,
      plan: {
        file: "powershell.exe",
        args: ["-NoExit"],
        cwd: "D:\\work",
        expect: { processes: ["powershell", "windowsterminal", "conhost", "openconsole"] },
      },
    });
    expect(planTerminal("work", HOME, null)).toMatchObject({ ok: false });
  });
});

describe("planApp", () => {
  const apps: RawApp[] = [
    { name: "Visual Studio Code", id: "Microsoft.VisualStudioCode", exe: "C:\\VS Code\\Code.exe" },
    { name: "Notepad", id: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App" },
    { name: "File Explorer", id: "Microsoft.Windows.Explorer" },
    { name: "Tools", id: "C:\\Tools\\run.cmd", exe: undefined as unknown as string },
  ].map((a) => (a.exe === undefined ? { name: a.name, id: a.id } : a));

  it("takes a full path as it is", () => {
    expect(planApp("C:\\Apps\\tool.exe", "~\\a.txt", HOME, apps)).toEqual({
      ok: true,
      plan: {
        file: "C:\\Apps\\tool.exe",
        args: ["C:\\Users\\me\\a.txt"],
        expect: { processes: ["tool"] },
      },
    });
  });

  it("finds Start menu apps by name or by .exe name, any case", () => {
    const code = {
      ok: true,
      plan: { file: "C:\\VS Code\\Code.exe", args: [], expect: { processes: ["code"] } },
    };
    expect(planApp("visual studio code", undefined, HOME, apps)).toEqual(code);
    expect(planApp("code", undefined, HOME, apps)).toEqual(code);
    expect(planApp("Code.exe", undefined, HOME, apps)).toEqual(code);
  });

  it("starts packaged and shell apps by their id", () => {
    expect(planApp("Notepad", undefined, HOME, apps)).toEqual({
      ok: true,
      plan: {
        file: "shell:AppsFolder\\Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
        args: [],
        expect: { processes: [], aumid: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App" },
      },
    });
    expect(planApp("File Explorer", undefined, HOME, apps)).toEqual({
      ok: true,
      plan: {
        file: "shell:AppsFolder\\Microsoft.Windows.Explorer",
        args: [],
        expect: { processes: [] },
      },
    });
  });

  it("asks for a lookup, then uses App Paths or PATH", () => {
    expect(planApp("Notepad", "C:\\a.txt", HOME, apps)).toBeNull();
    expect(
      planApp(
        "Notepad",
        "C:\\a.txt",
        HOME,
        apps,
        "C:\\Program Files\\WindowsApps\\N_1\\Notepad.exe",
      ),
    ).toEqual({
      ok: true,
      plan: { file: "Notepad.exe", args: ["C:\\a.txt"], expect: { processes: ["notepad"] } },
    });
    expect(planApp("chrome", undefined, HOME, apps)).toBeNull();
    expect(planApp("chrome", undefined, HOME, apps, "C:\\Chrome\\chrome.exe")).toMatchObject({
      ok: true,
      plan: { file: "C:\\Chrome\\chrome.exe", expect: { processes: ["chrome"] } },
    });
  });

  it("says why when it cannot", () => {
    expect(planApp("Nope", undefined, HOME, apps, null)).toEqual({
      ok: false,
      message: "Nope was not found. Use its name from the Start menu or the full path to its .exe.",
    });
    expect(planApp("Notepad", "C:\\a.txt", HOME, apps, null)).toEqual({
      ok: false,
      message: "Notepad cannot open a file from a mode. Use the full path to its .exe instead.",
    });
    expect(planApp("code", "notes.md", HOME, apps)).toMatchObject({ ok: false });
    // cmd.exe would read the file name as more commands.
    expect(planApp("C:\\Tools\\run.cmd", "C:\\x & calc", HOME, apps)).toEqual({
      ok: false,
      message: "A batch file cannot open a file from a mode: C:\\Tools\\run.cmd",
    });
    expect(planApp("C:\\Tools\\run.cmd", undefined, HOME, apps)).toMatchObject({
      ok: true,
      plan: { args: [], expect: { processes: [] } },
    });
  });
});
