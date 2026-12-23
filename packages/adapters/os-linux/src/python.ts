import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { firstLine, type HelperProcess } from "@deskos/os-helper";

/**
 * Starts the Linux helper: helper.py on the system's python3, isolated
 * (`-I`: no PYTHON* variables, no user site-packages, not the script's
 * folder on the import path), with only the standard library.
 */

/** helper.py's exit codes. */
export const EXIT_NO_DISPLAY = 4;
export const EXIT_NO_XLIB = 5;

export const HELPER_FILE = fileURLToPath(new URL("./helper/helper.py", import.meta.url));

export function spawnPythonHelper(
  python: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[] = ["-I", HELPER_FILE],
): HelperProcess {
  const child = spawn(python, [...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
    windowsHide: true,
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  // A helper that died mid-write must not take the daemon down with EPIPE.
  child.stdin.on("error", () => {});
  // The daemon's own work keeps Node running; the helper alone never does.
  child.unref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    (stream as unknown as { unref?: () => void }).unref?.();
  }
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

export const NO_PYTHON_MESSAGE =
  "DeskOS needs python3 to arrange windows on Linux. Install it with your package manager, then try again.";

export function linuxStartFailure(code: number | null, stderr: string, error?: Error): string {
  if (error && (error as NodeJS.ErrnoException).code === "ENOENT") return NO_PYTHON_MESSAGE;
  if (code === EXIT_NO_DISPLAY) {
    return "DeskOS could not reach the X display. It arranges windows only in a graphical session (X11).";
  }
  if (code === EXIT_NO_XLIB) {
    return "DeskOS could not load libX11, which it needs to arrange windows. Install it with your package manager (libx11-6 or libX11).";
  }
  const detail = firstLine(stderr) || (error ? error.message : "");
  return detail
    ? `The Linux helper stopped while starting: ${detail}`
    : `The Linux helper stopped while starting${code === null ? "" : ` (exit ${code})`}.`;
}
