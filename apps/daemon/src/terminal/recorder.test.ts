/** M5-T01 part 3b: commands get into the history of the right workspace, and only when it is on. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { runProcess, TerminalHistory } from "@deskos/core";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { openRecorder, readTyped } from "./recorder.ts";
import { commandText } from "./run-command.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const MAIN = path.join(import.meta.dirname, "terminal-main.ts");
const SECRET = "Hu7".repeat(3);

type Terminal = { capture?: boolean; keep_days?: number };

function setup(garden: Terminal = { capture: true }, shed: Terminal = { capture: true }) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const folder = path.join(t.dir, "my garden");
  // A workspace inside the other one.
  const inner = path.join(folder, "shed");
  mkdirSync(path.join(inner, "deep"), { recursive: true });
  const workspace = (id: string, at: string, terminal: Terminal) => ({
    id,
    name: id,
    type: "personal",
    path: at,
    terminal,
  });
  const workspaces = [workspace("shed", inner, shed), workspace("garden", folder, garden)];
  writeFileSync(path.join(t.dir, "config.json"), JSON.stringify({ workspaces }));
  const kept = (id: "garden" | "shed") => {
    const at = id === "shed" ? inner : folder;
    const internalDir = path.join(at, ".deskos");
    return new TerminalHistory({ internalDir, workspaceId: id, folder: at }).list();
  };
  const open = (cwd: string) => openRecorder({ configDir: t.dir, cwd });
  const main = (args: string[], cwd: string, input = "") =>
    runProcess(process.execPath, ["--experimental-strip-types", MAIN, ...args], {
      cwd,
      input,
      env: { ...process.env, DESKOS_HOME: t.dir, NODE_NO_WARNINGS: "1" },
    });
  return { dir: t.dir, folder, inner, kept, open, main };
}

const ls = { command: "ls", exitCode: 0, output: null };

describe("openRecorder", () => {
  it("keeps a command in the innermost workspace", async () => {
    const s = setup();
    expect(await (await s.open(path.join(s.inner, "deep"))).add(ls)).toBeNull();
    expect(await s.kept("garden")).toEqual([]);
    expect(await s.kept("shed")).toMatchObject([
      { command: "ls", folder: "deep", exit_code: 0, checkout: null, output: null },
    ]);
    expect(await (await s.open(s.folder)).add(ls)).toBeNull();
    expect(await s.kept("garden")).toMatchObject([{ command: "ls", folder: "" }]);
  });

  it("refuses where it is off, also inside a workspace where it is on", async () => {
    const s = setup({ capture: true }, {});
    expect(await (await s.open(s.inner)).add(ls)).toBe(
      "terminal history is off for the workspace shed",
    );
    expect(existsSync(path.join(s.inner, ".deskos"))).toBe(false);
    expect(await s.kept("garden")).toEqual([]);
  });

  it("refuses outside every workspace, and what starts with a space", async () => {
    const s = setup({ capture: true, keep_days: 2 });
    expect(await (await s.open(s.dir)).add(ls)).toBe("this folder is in no workspace");
    expect(await (await s.open(s.folder)).add({ ...ls, command: " ls" })).toBe(
      "it is empty or starts with a space",
    );
    expect(await s.kept("garden")).toEqual([]);
  });

  it("takes all of a value with spaces out of a command given as arguments", async () => {
    const s = setup();
    const spaced = `${"Hu7".repeat(2)} it's ${"Wq9".repeat(2)}`;
    const argv = ["docker", "run", "-e", `DB_PASSWORD=${spaced}`, "--token", spaced, "x"];
    await (await s.open(s.folder)).add({ ...ls, command: commandText(argv) });
    expect((await s.kept("garden"))[0]?.command).toBe(
      "docker run -e DB_PASSWORD=[redacted] --token [redacted] x",
    );
  });

  it("notes the branch that is checked out", async () => {
    const s = setup();
    const made = await runProcess("git", ["init", "-q", "-b", "topic-1"], { cwd: s.folder });
    expect(made.code).toBe(0);
    await (await s.open(s.folder)).add(ls);
    expect(await s.kept("garden")).toMatchObject([{ checkout: "topic-1" }]);
  });
});

describe("readTyped", () => {
  const read = (...chunks: string[]) => readTyped(Readable.from(chunks.map((c) => Buffer.from(c))));

  it("keeps a space in front, and drops the mark of an encoding", async () => {
    expect(await read(" secret ", "thing\n")).toBe(" secret thing\n");
    expect(await read("\uFEFFls")).toBe("ls");
  });

  it("stops reading what is far too long", async () => {
    expect((await read("a".repeat(65_000), "b")).includes("b")).toBe(false);
  });
});

describe("the command itself", () => {
  it("runs a program, passes on how it went, and keeps it without secrets", async () => {
    const s = setup();
    const code = 'console.log("refused " + process.argv[2]); process.exit(4)';
    const argv = ["run", "--", process.execPath, "-e", code, "--", "--password", SECRET];
    const ran = await s.main(argv, s.folder);
    expect(ran).toMatchObject({ code: 4, stdout: `refused ${SECRET}\n`, stderr: "" });
    const [record] = await s.kept("garden");
    expect(record).toMatchObject({ exit_code: 4, output: "refused [redacted]" });
    expect(record?.command.endsWith("--password [redacted]")).toBe(true);
  });

  it("runs it also where nothing is kept, and says so", async () => {
    const s = setup({});
    const ran = await s.main(["run", process.execPath, "-e", "process.exit(5)"], s.folder);
    expect(ran.code).toBe(5);
    expect(ran.stderr).toBe("deskos: not kept: terminal history is off for the workspace garden\n");
    writeFileSync(path.join(s.dir, "config.json"), "{");
    const broken = await s.main(["run", process.execPath, "-e", "process.exit(5)"], s.folder);
    expect(broken.code).toBe(5);
    expect(broken.stderr).toMatch(/^deskos: not kept: /);
  });

  it("says when the program is not there", async () => {
    const s = setup();
    const ran = await s.main(["run", "--", "no-such-program-here"], s.folder);
    expect(ran.code).toBe(127);
    expect(ran.stderr).toMatch(/^deskos: could not run no-such-program-here: /);
    expect(await s.kept("garden")).toEqual([]);
  });

  it("keeps a command that ran, from its input", async () => {
    const s = setup();
    const ran = await s.main(["record", "--exit", "1"], s.folder, `tool --token ${SECRET}\n`);
    expect(ran).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(await s.kept("garden")).toMatchObject([
      { command: "tool --token [redacted]", exit_code: 1, output: null },
    ]);
  });

  it("leaves out a line that calls `run`, which keeps itself", async () => {
    const s = setup();
    for (const line of [`node "${MAIN}" run -- npm test`, "node a/terminal-main.ts run x"]) {
      expect(await s.main(["record"], s.folder, line)).toMatchObject({ code: 0, stderr: "" });
    }
    expect(await s.kept("garden")).toEqual([]);
  });

  it("explains itself", async () => {
    const s = setup();
    for (const args of [[], ["run"], ["record", "--exit", "x"], ["shell"], ["shell", "tcsh"]]) {
      const ran = await s.main(args, s.folder);
      expect(ran.code).toBe(1);
      expect(ran.stderr).toMatch(/usage:/);
    }
  });
});
