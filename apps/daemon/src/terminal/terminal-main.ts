import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { commandText, runCommand } from "./run-command.ts";
import { SHELLS, shellLines } from "./shell-lines.ts";

const USAGE = `usage:
  terminal-main.ts run -- <program> [arguments]   run it and keep how it went
  terminal-main.ts record [--exit <code>]         keep a command that ran; its text comes on stdin
  terminal-main.ts shell <${SHELLS.join("|")}>
                                                  print the lines for a shell's profile that keep every command`;

/** Loaded when needed: the command that `run` starts does not wait for it. */
async function openHere() {
  const [{ createSystemOsAdapter }, { openRecorder }] = await Promise.all([
    import("@deskos/os-system"),
    import("./recorder.ts"),
  ]);
  return openRecorder({ configDir: createSystemOsAdapter().configDir(), cwd: process.cwd() });
}

const say = (what: string, err: unknown) =>
  console.error(`deskos: ${what}: ${err instanceof Error ? err.message : err}`);

/** Whatever goes wrong with keeping it, the command runs and its exit code counts. */
async function run(argv: string[]): Promise<void> {
  const running = runCommand({ argv });
  const opening = openHere();
  // Told below, once the command is done.
  opening.catch(() => {});
  let ran: Awaited<typeof running>;
  try {
    ran = await running;
  } catch (err) {
    say(`could not run ${argv[0]}`, err);
    process.exitCode = 127;
    return;
  }
  process.exitCode = ran.code;
  try {
    const recorder = await opening;
    const refused = await recorder.add({
      command: commandText(argv),
      exitCode: ran.code,
      output: ran.output,
    });
    if (refused !== null) say("not kept", refused);
  } catch (err) {
    say("not kept", err);
  }
}

async function record(args: string[]): Promise<void> {
  // The text is never an argument: those show in process lists.
  const { values } = parseArgs({ args, options: { exit: { type: "string" } }, strict: true });
  if (values.exit !== undefined && !/^-?\d{1,10}$/.test(values.exit)) throw new Error(USAGE);
  if (process.stdin.isTTY) throw new Error(USAGE);
  const { keepsItself, readTyped } = await import("./recorder.ts");
  const command = await readTyped(process.stdin);
  if (keepsItself(command)) return;
  const refused = await (await openHere()).add({
    command,
    exitCode: values.exit === undefined ? null : Number(values.exit),
    output: null,
  });
  if (refused !== null) say("not kept", refused);
}

async function main(): Promise<void> {
  const [what, ...rest] = process.argv.slice(2);
  const argv = rest[0] === "--" ? rest.slice(1) : rest;
  if (what === "run" && argv[0]) return run(argv);
  if (what === "record") return record(rest);
  const shell = SHELLS.find((s) => what === "shell" && s === rest[0]);
  if (shell) {
    const here = { node: process.execPath, main: fileURLToPath(import.meta.url) };
    process.stdout.write(shellLines(shell, here));
    return;
  }
  throw new Error(USAGE);
}

main().catch((err: unknown) => {
  console.error("deskos:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
