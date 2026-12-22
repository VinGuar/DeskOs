import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { CommandNotFoundError, resolveCommand, UnsafeCommandError } from "./resolve-command.ts";
import { runProcess } from "./run-process.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

describe("resolveCommand", () => {
  it("leaves the command alone on macOS and Linux", () => {
    for (const platform of ["linux", "darwin"]) {
      expect(resolveCommand("pnpm", ["test", "a&b"], { platform })).toEqual({
        command: "pnpm",
        args: ["test", "a&b"],
        windowsVerbatimArguments: false,
      });
    }
  });
});

describe("resolveCommand with Windows lookup rules, on any OS", () => {
  const files = new Set(
    [
      "C:\\tools\\pnpm.cmd",
      "C:\\tools\\pnpm",
      "C:\\Program Files (x86)\\node\\node.exe",
      "C:\\work\\box\\planted.cmd",
      "C:\\work\\box\\scripts\\check.bat",
    ].map((f) => f.toLowerCase()),
  );
  const win = {
    platform: "win32",
    cwd: "C:\\work\\box",
    env: { path: '"C:\\Program Files (x86)\\node";C:\\tools', ComSpec: "C:\\Windows\\cmd.exe" },
    isFile: (p: string) => files.has(p.toLowerCase()),
  };

  it("finds programs on PATH in PATHEXT order, whatever the variable's case", () => {
    expect(resolveCommand("node", ["-v"], win)).toEqual({
      command: "C:\\Program Files (x86)\\node\\node.EXE",
      args: ["-v"],
      windowsVerbatimArguments: false,
    });
    // pnpm.cmd wins over an extensionless file named pnpm: PATHEXT order.
    expect(resolveCommand("pnpm", ["test", "my lib"], win)).toEqual({
      command: "C:\\Windows\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\tools\\pnpm.CMD" "test" "my lib""'],
      windowsVerbatimArguments: true,
    });
  });

  it("honors PATHEXT, falls back to cmd.exe, and resolves a folder against the working folder", () => {
    const exeOnly = { ...win, env: { PATH: "C:\\tools", PATHEXT: ".EXE" } };
    expect(() => resolveCommand("pnpm", [], exeOnly)).toThrow(CommandNotFoundError);
    const noComSpec = { ...win, env: { PATH: "C:\\tools" } };
    expect(resolveCommand("pnpm", [], noComSpec).command).toBe("cmd.exe");
    expect(resolveCommand("scripts\\check", ["--all"], win).args[3]).toBe(
      '""C:\\work\\box\\scripts\\check.BAT" "--all""',
    );
  });

  it("never looks in the working folder for a bare name, and refuses unsafe tokens", () => {
    expect(() => resolveCommand("planted", [], win)).toThrow(CommandNotFoundError);
    expect(() => resolveCommand("pnpm", ["a&b"], win)).toThrow(UnsafeCommandError);
    expect(() => resolveCommand("pnpm", ["dir\\"], win)).toThrow(UnsafeCommandError);
    expect(() => resolveCommand("node", ["a&b"], win)).not.toThrow();
  });
});

describe.runIf(process.platform === "win32")("resolveCommand on Windows", () => {
  /** A folder with a `.cmd` shim that prints the arguments it received, as JSON. */
  const shimDir = () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const bin = path.join(t.dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "echoargs.cmd"),
      `@echo off\r\n"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`,
    );
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k.toUpperCase() !== "PATH") env[k] = v;
    }
    env.Path = `${bin};${process.env.Path ?? process.env.PATH ?? ""}`;
    return { dir: t.dir, bin, env };
  };

  it("starts a .exe by its full path from PATH", () => {
    const r = resolveCommand("node", ["-v"], { env: process.env });
    expect(path.isAbsolute(r.command)).toBe(true);
    expect(r.command.toLowerCase().endsWith(".exe")).toBe(true);
    expect(r).toMatchObject({ args: ["-v"], windowsVerbatimArguments: false });
  });

  it("runs a .cmd shim through cmd.exe with every argument intact", async () => {
    const { env, dir } = shimDir();
    const args = ["plain", "with space", "(parens)", "", "C:\\dir\\file.txt"];
    const r = resolveCommand("echoargs", args, { env, cwd: dir });
    expect(r.windowsVerbatimArguments).toBe(true);
    expect(r.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    const out = await runProcess(r.command, r.args, {
      env,
      cwd: dir,
      windowsVerbatimArguments: true,
    });
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual(args);
  });

  it("refuses arguments cmd.exe could interpret", () => {
    const { env } = shimDir();
    for (const bad of [
      "a&b",
      "x|y",
      "<in",
      "out>",
      "%PATH%",
      "wow!",
      'say "hi"',
      "a^b",
      "c:\\dir\\",
      "two\nlines",
    ]) {
      expect(() => resolveCommand("echoargs", [bad], { env })).toThrow(UnsafeCommandError);
    }
    // A .exe gets its arguments through CreateProcess, no cmd.exe: nothing to refuse.
    expect(() => resolveCommand(process.execPath, ["a&b"], { env })).not.toThrow();
  });

  it("never finds a bare name in the working folder", () => {
    const { dir, env } = shimDir();
    writeFileSync(path.join(dir, "planted.cmd"), "@echo off\r\necho planted\r\n");
    expect(() => resolveCommand("planted", [], { env, cwd: dir })).toThrow(CommandNotFoundError);
    // Named with a folder, it is the owner's explicit choice.
    expect(resolveCommand(".\\planted.cmd", [], { env, cwd: dir }).args[3]).toContain(
      "planted.cmd",
    );
  });

  it("refuses a program that is not on PATH", () => {
    expect(() => resolveCommand("deskos-no-such-program-0", [], { env: process.env })).toThrow(
      CommandNotFoundError,
    );
  });
});
