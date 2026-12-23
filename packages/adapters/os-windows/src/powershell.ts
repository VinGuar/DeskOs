import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { firstLine, type HelperProcess } from "@deskos/os-helper";

/**
 * Starts the Windows helper: Windows PowerShell 5.1, which ships with
 * Windows 10 and 11, compiling helper.cs once per start with Add-Type.
 */

/** The bootstrap's exit code when PowerShell runs in Constrained Language mode. */
export const CONSTRAINED_EXIT = 3;

/**
 * Reads helper.ps1 from line 1 of stdin and runs it with the same reader,
 * which reads helper.cs from line 2. Passed with -Command, which execution
 * policy does not govern; no script file is ever written.
 */
export const BOOTSTRAP = [
  "$ErrorActionPreference='Stop'",
  "if($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage'){exit 3}",
  "$r=New-Object IO.StreamReader([Console]::OpenStandardInput(),(New-Object Text.UTF8Encoding $false))",
  "& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($r.ReadLine())))) $r",
].join(";");

/** Windows PowerShell 5.1 from the Windows folder, never whatever PATH finds first. */
export function powershellPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const root = env.SystemRoot ?? env.windir ?? "C:\\Windows";
  return path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function sourceLine(file: string): string {
  const text = readFileSync(new URL(`./helper/${file}`, import.meta.url), "utf8").replace(
    /^\uFEFF/,
    "",
  );
  return Buffer.from(text, "utf8").toString("base64");
}

export function spawnPowerShellHelper(): HelperProcess {
  const child = spawn(
    powershellPath(),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", BOOTSTRAP],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  // A helper that died mid-write must not take the daemon down with EPIPE.
  child.stdin.on("error", () => {});
  // The daemon's own work keeps Node running; the helper alone never does.
  child.unref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    (stream as unknown as { unref?: () => void }).unref?.();
  }
  child.stdin.write(`${sourceLine("helper.ps1")}\n${sourceLine("helper.cs")}\n`);
  let exited = false;
  return {
    write: (text) => {
      if (child.stdin.writable) child.stdin.write(text);
    },
    onOutput: (cb) => child.stdout.on("data", cb),
    onErrorOutput: (cb) => child.stderr.on("data", cb),
    onExit: (cb) => {
      const once = (code: number | null, error?: Error) => {
        if (exited) return;
        exited = true;
        cb(code, error);
      };
      child.once("exit", (code) => once(code));
      child.once("error", (err) => once(null, err));
    },
    kill: () => {
      child.kill();
    },
  };
}

export function windowsStartFailure(code: number | null, stderr: string, error?: Error): string {
  if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
    return "Windows PowerShell was not found, so DeskOS cannot control windows on this computer.";
  }
  if (code === CONSTRAINED_EXIT) {
    return "PowerShell is locked to Constrained Language mode on this computer (an IT policy), so DeskOS cannot control windows here.";
  }
  const detail = firstLine(stderr) || (error ? error.message : "");
  return detail
    ? `The Windows helper stopped while starting: ${detail}`
    : "The Windows helper stopped while starting.";
}
