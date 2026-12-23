import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import {
  CommandNotFoundError,
  type ResolvedCommand,
  resolveCommand,
  sandboxEnv,
  UnsafeCommandError,
} from "@deskos/core";
import { McpFailure } from "./failure.ts";

/** A running server as the client uses it. Tests script one. */
export interface ServerProcess {
  write(text: string): void;
  onOutput(cb: (chunk: Buffer) => void): void;
  /** Exactly once: the exit code, or the error that kept it from starting. */
  onExit(cb: (code: number | null, error?: Error) => void): void;
  /** Asks it to stop: a server ends when its input does. */
  closeInput(): void;
  /** Stops it and whatever it started. */
  kill(): void;
}

export interface ServerCommand {
  readonly command: string;
  readonly args: readonly string[];
  /** What the owner gives this server, on top of the basics (PATH, home, temp). */
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd: string;
}

/**
 * Starts a server from an argument array, never a shell line. Its
 * environment is an allowlist plus the owner's own entries, so nothing else
 * in DeskOS's environment reaches it.
 */
export function startServer(
  server: ServerCommand,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): ServerProcess {
  const env = sandboxEnv(baseEnv, server.env);
  const resolved = resolve(server, env);
  const windows = process.platform === "win32";
  const child = spawn(resolved.command, resolved.args, {
    cwd: server.cwd,
    env,
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: resolved.windowsVerbatimArguments,
    // A group of its own, so that kill reaches what a launcher like npx started.
    detached: !windows,
    // What a server logs is untrusted and may hold secrets: nobody reads it.
    stdio: ["pipe", "pipe", "ignore"],
  });
  // Writing to a server that just stopped fails; its exit says so already.
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  return {
    write: (text) => {
      child.stdin.write(text);
    },
    onOutput: (cb) => {
      child.stdout.on("data", cb);
    },
    onExit: (cb) => {
      let told = false;
      const tell = (code: number | null, error?: Error) => {
        if (told) return;
        told = true;
        cb(code, error);
      };
      child.on("error", (err) => {
        // A failed kill lands here too, and then the process still runs.
        if (child.pid === undefined) tell(null, err);
      });
      child.on("close", (code) => tell(code));
    },
    closeInput: () => {
      child.stdin.end();
    },
    kill: () => killTree(child, windows, env),
  };
}

function resolve(server: ServerCommand, env: Record<string, string>): ResolvedCommand {
  try {
    return resolveCommand(server.command, server.args, { cwd: server.cwd, env });
  } catch (err) {
    if (err instanceof CommandNotFoundError) throw new McpFailure(err.message);
    if (err instanceof UnsafeCommandError) {
      // Its message quotes the argument, which may be a secret.
      throw new McpFailure(
        "an argument for the MCP server has a character that a .cmd or .bat program cannot be given",
      );
    }
    throw err;
  }
}

function killTree(child: ChildProcess, windows: boolean, env: Record<string, string>): void {
  // Open output after the end: something it started still runs and holds it.
  const held = child.stdout !== null && !child.stdout.readableEnded && !child.stdout.destroyed;
  // Without this the end would never be told.
  child.stdout?.destroy();
  const { pid } = child;
  const ended = child.exitCode !== null || child.signalCode !== null;
  if (pid === undefined) return;
  if (!windows) {
    // Its group outlives a launcher that ended first. Only then, as the number
    // of a group that is gone may come back for another.
    if (ended && !held) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      if (!ended) child.kill("SIGKILL");
    }
    return;
  }
  if (ended) return;
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR ?? "C:\\Windows";
  const taskkill = path.win32.join(root, "System32", "taskkill.exe");
  const killer = spawn(taskkill, ["/pid", String(pid), "/T", "/F"], {
    shell: false,
    windowsHide: true,
    stdio: "ignore",
  });
  killer.on("error", () => child.kill());
}
