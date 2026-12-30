import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
// Not the whole of core: that takes a second to load, and the command must not wait for it.
import { resolveCommand } from "@deskos/core/resolve-command";

/**
 * Runs one command for the owner and keeps the end of what it prints (M5-T01
 * part 3b). Its output goes through as it comes, its input is the terminal's.
 * Design: DECISIONS.md "Recording commands (M5-T01, part 3b-1)".
 */

/** Twice what the history looks at, so what it cuts off is always whole lines. */
const MAX_KEPT_CHARS = 128_000;

export interface Finished {
  /** As a shell reports it: 128 and the signal's number when a signal ended it. */
  code: number;
  /** The end of what it printed, both streams in the order they came. Not redacted. */
  output: string;
}

export interface RunCommandOptions {
  /** Program and arguments. */
  argv: readonly string[];
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  cwd?: string;
}

/** Throws when the program cannot be started. */
export function runCommand(opts: RunCommandOptions): Promise<Finished> {
  const [program = "", ...args] = opts.argv;
  const cwd = opts.cwd ?? process.cwd();
  return new Promise((resolve, reject) => {
    const { command, ...how } = resolveCommand(program, args, { cwd });
    const child = spawn(command, how.args, {
      cwd,
      shell: false,
      windowsVerbatimArguments: how.windowsVerbatimArguments,
      stdio: ["inherit", "pipe", "pipe"],
    });

    let kept = "";
    const keep = (text: string) => {
      kept += text;
      // Not at every piece: a cut copies the whole text.
      if (kept.length > 2 * MAX_KEPT_CHARS) kept = kept.slice(-MAX_KEPT_CHARS);
    };
    const pass = (from: Readable, to: NodeJS.WritableStream) => {
      const decoder = new StringDecoder("utf8");
      from.on("data", (chunk: Buffer) => keep(decoder.write(chunk)));
      from.on("end", () => keep(decoder.end()));
      from.pipe(to, { end: false });
      // Its reader went away (`| head`): the command hears of it as it would without us.
      // Stays on: the error of a last write can come after the command ended.
      to.on("error", () => from.destroy());
    };
    pass(child.stdout, opts.stdout ?? process.stdout);
    pass(child.stderr, opts.stderr ?? process.stderr);

    // Ctrl+C reaches the command by itself. This one stays, to keep how it ended.
    const stay = () => {};
    const forward = (signal: NodeJS.Signals) => void child.kill(signal);
    process.on("SIGINT", stay);
    process.on("SIGTERM", forward);
    process.on("SIGHUP", forward);
    const finish = () => {
      process.off("SIGINT", stay);
      process.off("SIGTERM", forward);
      process.off("SIGHUP", forward);
    };
    child.on("error", (err) => {
      // A signal that could not be sent also comes here: then it still runs.
      if (child.pid !== undefined) return;
      finish();
      reject(err);
    });
    child.on("close", (code, signal) => {
      finish();
      resolve({
        code: code ?? 128 + (signal ? constants.signals[signal] : 0),
        output: kept,
      });
    });
  });
}

/**
 * The command as somebody would type it, for the history. Never run. A value
 * is quoted behind its name (`KEY='a b'`), where redaction finds all of it.
 */
export function commandText(argv: readonly string[]): string {
  return argv
    .map((word) => {
      const [, name = "", value = ""] = /^([\w.-]+=)?([\s\S]*)$/.exec(word) ?? [];
      return name + (name !== "" && value === "" ? "" : quoted(value));
    })
    .join(" ");
}

const quoted = (text: string) =>
  /^[\w@%+:,./\\=-]+$/.test(text) ? text : `'${text.replaceAll("'", String.raw`'\''`)}'`;
