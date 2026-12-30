/** M5-T01 part 3b-2: the lines for shell profiles, in the real shells, as somebody types there. */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { runProcess, TerminalHistory } from "@deskos/core";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { type Shell, shellLines } from "./shell-lines.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const MAIN = path.join(import.meta.dirname, "terminal-main.ts");
const STUB = path.join(import.meta.dirname, "shell-stub.fixture.mjs");

interface Call {
  text: string;
  args: string[];
  cwd: string;
}

/** A program that is there, or null. */
async function found(program: string, args: string[]): Promise<string | null> {
  try {
    return (await runProcess(program, args)).code === 0 ? program : null;
  } catch {
    return null;
  }
}

/** On Windows the `bash` on the path can be the one of WSL: take Git's. */
async function gitBash(): Promise<string | null> {
  const at = (await runProcess("git", ["--exec-path"])).stdout.trim();
  const bash = path.resolve(at, "../../../bin/bash.exe");
  return existsSync(bash) ? bash : null;
}

const windows = process.platform === "win32";
// Not a newer one that somebody installed: macOS comes with 3.2.
const systemBash = process.platform === "darwin" ? "/bin/bash" : "bash";
const programs: Record<Shell, string | null> = {
  bash: windows ? await gitBash() : await found(systemBash, ["--version"]),
  zsh: windows ? null : await found("zsh", ["--version"]),
  // `script` below takes other arguments on macOS.
  fish: process.platform === "linux" ? await found("fish", ["--version"]) : null,
  powershell: windows ? "powershell.exe" : await found("pwsh", ["-Version"]),
};

interface TypeOptions {
  /** In the profile, ahead of our lines. */
  before?: string;
  main?: string;
  /** Type into a terminal that closes when the shell ends (Linux). fish always gets one. */
  terminal?: boolean;
  /** How long the stand-in recorder waits before it does anything. */
  waitMs?: number;
}

function setup(shell: Shell) {
  const t = makeTempDir();
  // A shell that just ended can hold its folder for a moment on Windows.
  cleanups.push(t.cleanup);
  const dir = realpathSync(t.dir);
  // What a shell could trip over in a path. No backslash: node loads no module from there.
  const odd = path.join(dir, windows ? "it's $HOME é" : "it's $HOME é \"");
  mkdirSync(path.join(dir, "work", "sub"), { recursive: true });
  mkdirSync(odd);
  const stub = path.join(odd, "stub.mjs");
  copyFileSync(STUB, stub);
  const program = programs[shell] ?? "";

  let printed = "";

  /** Types the lines and gives what was printed. */
  async function type(lines: string[], opts: TypeOptions = {}) {
    const ours = shellLines(shell, { node: process.execPath, main: opts.main ?? stub });
    const profile = path.join(dir, shell === "powershell" ? "profile.ps1" : "profile");
    // Twice, as when somebody loads the profile again.
    writeFileSync(profile, `${opts.before ?? ""}\n${ours}\n${ours}`);
    const args: Record<Shell, string[]> = {
      bash: ["--noprofile", "--rcfile", profile, "-i"],
      zsh: ["-f", "-i"],
      fish: ["--no-config", "-i", "-C", `source "${profile}"`],
      powershell: ["-NoProfile", "-NoLogo", "-NoExit", "-Command", `. '${profile}'`],
    };
    const first = shell === "zsh" ? [`source '${profile}'`] : [];
    // fish reads its commands only from a terminal: `script` gives it one.
    const terminal = opts.terminal || shell === "fish";
    const line = [program, ...args[shell]].map((word) => `'${word}'`).join(" ");
    const scripted = ["-qec", line, "/dev/null"];
    const ran = await runProcess(terminal ? "script" : program, terminal ? scripted : args[shell], {
      cwd: path.join(dir, "work"),
      input: [...first, ...lines, "exit", ""].join(terminal ? "\r" : "\n"),
      env: {
        ...process.env,
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        XDG_DATA_HOME: dir,
        DESKOS_HOME: dir,
        TERM: terminal ? "xterm" : "dumb",
        HISTFILE: "",
        DESKOS_STUB_WAIT_MS: String(opts.waitMs ?? 0),
      },
    });
    printed = ran.stdout + ran.stderr;
    return printed;
  }

  const calls = (): Call[] =>
    readdirSync(dir)
      .filter((f) => f.endsWith(".json") && f.startsWith("call-"))
      .map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")) as Call);

  /** What was recorded, in the order of its text: the recorders run beside each other. */
  async function recorded(count: number) {
    await expect
      .poll(() => calls().length, { timeout: 15_000, message: printed })
      .toBeGreaterThanOrEqual(count);
    // Time for one too many to show up.
    await new Promise((r) => setTimeout(r, 500));
    return calls()
      .map((c) => [c.text.trimEnd(), c.args.join(" "), path.relative(dir, c.cwd)])
      .sort((a, b) => ((a[0] ?? "") < (b[0] ?? "") ? -1 : 1));
  }

  return { dir, type, recorded };
}

const sub = path.join("work", "sub");

describe.skipIf(!programs.bash)("bash", () => {
  it("records each command once, with its folder and exit code", async () => {
    const s = setup("bash");
    const before = "HISTCONTROL=ignorespace\nPROMPT_COMMAND='echo \"own=$?\"'";
    const lines = ["echo one", "", "(exit 3)", " echo hidden", "", "echo one", "cd sub"];
    const out = await s.type([...lines, `echo "it's é" '\\n' $HOME`], { before });
    expect(await s.recorded(5)).toEqual([
      ["(exit 3)", "record --exit 3", "work"],
      ["cd sub", "record --exit 0", sub],
      [`echo "it's é" '\\n' $HOME`, "record --exit 0", sub],
      ["echo one", "record --exit 0", "work"],
      ["echo one", "record --exit 0", "work"],
    ]);
    // The owner's own prompt command still sees how the command ended.
    expect(out).toContain("own=3");
  });

  it("keeps a space in front, for the recorder to see", async () => {
    const s = setup("bash");
    await s.type([" echo hidden"], { before: "HISTCONTROL=" });
    expect(await s.recorded(1)).toEqual([[" echo hidden", "record --exit 0", "work"]]);
  });

  it("fits in a prompt command that is a list", async () => {
    const s = setup("bash");
    const before = `PROMPT_COMMAND=('echo "own=$?"' 'history -s from elsewhere $RANDOM')`;
    const out = await s.type(["(exit 3)", "", ""], { before });
    expect(await s.recorded(1)).toEqual([["(exit 3)", "record --exit 3", "work"]]);
    expect(out).toContain("own=3");
  });

  it("does not take what another terminal ran, loaded by the owner's prompt, for typed here", async () => {
    const s = setup("bash");
    const before = "set -u\nPROMPT_COMMAND='history -s from elsewhere $RANDOM'";
    await s.type(["", "echo one", "", ""], { before });
    expect(await s.recorded(1)).toEqual([["echo one", "record --exit 0", "work"]]);
  });
});

describe.skipIf(!programs.zsh)("zsh", () => {
  it("records each command once, with its folder and exit code", async () => {
    const s = setup("zsh");
    const before = 'setopt hist_ignore_space\nprecmd() { echo "own=$?" }';
    const lines = ["echo one", "", "(exit 3)", " echo hidden", "", "echo one", "cd sub"];
    const out = await s.type([...lines, `echo "it's é" '\\n' $HOME`], { before });
    expect(await s.recorded(6)).toEqual([
      // The recorder drops it.
      [" echo hidden", "record --exit 0", "work"],
      ["(exit 3)", "record --exit 3", "work"],
      ["cd sub", "record --exit 0", sub],
      [`echo "it's é" '\\n' $HOME`, "record --exit 0", sub],
      ["echo one", "record --exit 0", "work"],
      ["echo one", "record --exit 0", "work"],
    ]);
    expect(out).toContain("own=3");
  });
});

describe.skipIf(!programs.fish)("fish", () => {
  it("records each command once, with its folder and exit code", async () => {
    const s = setup("fish");
    const lines = ["echo one", "", "sh -c 'exit 3'", " echo hidden", "", "cd sub", "echo 'é \\n'"];
    await s.type(lines);
    expect(await s.recorded(5)).toEqual([
      // The recorder drops it.
      [" echo hidden", "record --exit 0", "work"],
      ["cd sub", "record --exit 0", sub],
      ["echo 'é \\n'", "record --exit 0", sub],
      ["echo one", "record --exit 0", "work"],
      ["sh -c 'exit 3'", "record --exit 3", "work"],
    ]);
  });
});

describe.skipIf(process.platform !== "linux")("a terminal closed right after a command", () => {
  for (const shell of ["bash", "zsh", "fish"] as const) {
    it.skipIf(!programs[shell])(`does not stop the recorder (${shell})`, async () => {
      const s = setup(shell);
      await s.type(["echo last"], { terminal: true, waitMs: 1000 });
      expect(await s.recorded(1)).toEqual([["echo last", "record --exit 0", "work"]]);
    });
  }
});

describe.skipIf(!programs.powershell)("PowerShell", () => {
  it("records each command once, with its folder and exit code", async () => {
    const s = setup("powershell");
    const before = [
      "Set-StrictMode -Version Latest",
      'function global:prompt { "own=$? $(Get-Variable LASTEXITCODE -ValueOnly -ErrorAction Ignore)> " }',
    ].join("\n");
    const node = `& '${process.execPath}' -e 'process.exit(3)'`;
    const lines = ["Get-Item no-such-thing", node, "", " echo hidden", "echo one", "echo one"];
    const out = await s.type([...lines, "cd sub", `echo "it's" '\\n'`, "cd Env:"], { before });
    expect(await s.recorded(7)).toEqual(
      [
        // The recorder drops it.
        [" echo hidden", "record --exit 0", "work"],
        [node, "record --exit 3", "work"],
        // A cmdlet has no exit code.
        ["Get-Item no-such-thing", "record", "work"],
        ["cd sub", "record --exit 0", sub],
        [`echo "it's" '\\n'`, "record --exit 0", sub],
        ["echo one", "record --exit 0", "work"],
        ["echo one", "record --exit 0", "work"],
      ].sort((a, b) => ((a[0] ?? "") < (b[0] ?? "") ? -1 : 1)),
    );
    // The owner's own prompt still sees how the command ended.
    expect(out).toContain("own=False 3> ");
    expect(out).toContain("own=True 3> ");
  });
});

describe("the lines", () => {
  it("are plain ASCII for PowerShell, whatever the path", () => {
    const lines = shellLines("powershell", { node: "C:\\é\\node.exe", main: "C:\\it’s\\m.ts" });
    expect(/^[\n\x20-\x7e]*$/.test(lines)).toBe(true);
    expect(lines).toContain("('C:\\'+[char]233+'\\node.exe')");
  });

  it("quote what each shell would read in a path", () => {
    const odd = { node: "/a b/n", main: "/it's \\ $x/m.ts" };
    expect(shellLines("bash", odd)).toContain(String.raw` '/it'\''s \ $x/m.ts' record`);
    expect(shellLines("zsh", odd)).toContain(String.raw` '/it'\''s \ $x/m.ts' record`);
    expect(shellLines("fish", odd)).toContain(String.raw` '/it\'s \\ $x/m.ts' record`);
    expect(shellLines("powershell", odd)).toContain(String.raw` "/it''s \ $x/m.ts" record')`);
  });

  it.each(["bash", "zsh", "fish", "powershell"] as const)(
    "for %s are printed with full paths",
    async (shell) => {
      const args = ["--experimental-strip-types", MAIN, "shell", shell];
      const env = { ...process.env, NODE_NO_WARNINGS: "1" };
      const ran = await runProcess(process.execPath, args, { env });
      expect(ran).toMatchObject({ code: 0, stderr: "" });
      expect(ran.stdout).toBe(shellLines(shell, { node: process.execPath, main: MAIN }));
    },
  );

  const any = windows ? "powershell" : "bash";
  it("end up in the history of the workspace", async () => {
    const s = setup(any);
    const folder = path.join(s.dir, "work");
    const garden = { id: "garden", name: "garden", type: "personal", path: folder };
    const config = { workspaces: [{ ...garden, terminal: { capture: true } }] };
    writeFileSync(path.join(s.dir, "config.json"), JSON.stringify(config));
    await s.type(["echo é", " echo hidden"], { main: MAIN });
    const internalDir = path.join(folder, ".deskos");
    const history = new TerminalHistory({ internalDir, workspaceId: "garden", folder });
    const kept = async () => (await history.list()).map((r) => [r.command, r.exit_code]);
    const encoded = windows ? expect.stringMatching(/^echo /) : "echo é";
    await expect.poll(kept, { timeout: 15_000 }).toEqual([[encoded, 0]]);
  });
});

it("finds every shell where CI must have them", () => {
  if (!process.env.DESKOS_REQUIRE_SHELLS) return;
  expect(Object.entries(programs).filter(([, at]) => !at)).toEqual([]);
});
