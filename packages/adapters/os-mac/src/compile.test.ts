import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunProcessResult } from "@deskos/core";
import { HelperError } from "@deskos/os-helper";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLANG_ARGS,
  compileError,
  developerDir,
  helperFolder,
  helperKey,
  helperPath,
  helperSource,
  prepareHelper,
  type Run,
  TOOLS_MESSAGE,
} from "./compile.ts";

const CLT = "/Library/Developer/CommandLineTools";
const XCODE = "/Applications/Xcode.app/Contents/Developer";
const SOURCE = "int main(void) { return 0; }\n";

function result(over: Partial<RunProcessResult> = {}): RunProcessResult {
  return {
    code: 0,
    stdout: "",
    stderr: "",
    truncated: false,
    timedOut: false,
    aborted: false,
    ...over,
  };
}

interface Call {
  command: string;
  args: readonly string[];
  input?: string;
}

/** A Mac with or without the tools; clang writes its output file unless told otherwise. */
function mac(opts: { dir?: string | null; clang?: (out: string) => RunProcessResult } = {}) {
  const calls: Call[] = [];
  const dir = opts.dir === undefined ? CLT : opts.dir;
  const run: Run = async (command, args, o) => {
    calls.push({ command, args, ...(o.input === undefined ? {} : { input: o.input }) });
    if (command === "/usr/bin/xcode-select") {
      return dir === null
        ? result({
            code: 2,
            stderr: "xcode-select: error: unable to get active developer directory",
          })
        : result({ stdout: `${dir}\n` });
    }
    if (command === "/usr/bin/clang") {
      const out = args[args.indexOf("-o") + 1] ?? "";
      if (opts.clang) return opts.clang(out);
      writeFileSync(out, "binary");
      return result();
    }
    throw new Error(`unexpected ${command}`);
  };
  const exists = (p: string) =>
    (dir !== null && p === path.posix.join(dir, "usr", "bin", "clang")) || existsSync(p);
  return { calls, run, exists };
}

describe("the helper's source and where its build goes", () => {
  it("reads helper.m", () => {
    const source = helperSource();
    expect(source).toContain("RegisterEventHotKey");
    expect(source).toContain("int main(");
  });

  it("keys a build by source, flags, and CPU", () => {
    const key = helperKey(SOURCE, "arm64");
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(helperKey(SOURCE, "arm64")).toBe(key);
    expect(helperKey(`${SOURCE} `, "arm64")).not.toBe(key);
    expect(helperKey(SOURCE, "x64")).not.toBe(key);
    expect(helperPath("/cfg", key)).toBe(path.join("/cfg", "desk-helper", key, "deskos-desk"));
  });
});

describe("developerDir", () => {
  it("finds the Command Line Tools or Xcode", async () => {
    const clt = mac();
    expect(await developerDir(clt.run, clt.exists)).toBe(CLT);
    const xcode = mac({ dir: XCODE });
    const xcodeClang = `${XCODE}/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang`;
    expect(await developerDir(xcode.run, (p) => p === xcodeClang)).toBe(XCODE);
    expect(xcode.calls).toEqual([{ command: "/usr/bin/xcode-select", args: ["-p"] }]);
  });

  it("is null without them, never starting the installer", async () => {
    const none = mac({ dir: null });
    expect(await developerDir(none.run, none.exists)).toBeNull();
    const stale = mac({ dir: "/Library/Developer/Gone" });
    expect(await developerDir(stale.run, () => false)).toBeNull();
    const broken: Run = async () => {
      throw new Error("could not start /usr/bin/xcode-select: ENOENT");
    };
    expect(await developerDir(broken, () => true)).toBeNull();
  });
});

describe("compileError", () => {
  it("picks the first error line", () => {
    const stderr = [
      "<stdin>:10:5: warning: unused variable 'x' [-Wunused-variable]",
      "<stdin>:12:3: error: use of undeclared identifier 'y'",
      "<stdin>:14:3: error: another",
    ].join("\n");
    expect(compileError(stderr)).toBe("<stdin>:12:3: error: use of undeclared identifier 'y'");
    expect(compileError("clang: error: no input files\n")).toBe("clang: error: no input files");
    expect(compileError("ld: something odd\n")).toBe("ld: something odd");
    expect(compileError("")).toBe("");
  });
});

describe("prepareHelper", () => {
  let configDir: string;

  beforeEach(() => {
    configDir = mkdtempSync(path.join(os.tmpdir(), "deskos-mac-helper-"));
  });

  afterEach(() => {
    rmSync(configDir, { recursive: true, force: true });
  });

  it("builds the helper once from stdin and keeps it", async () => {
    const m = mac();
    const file = await prepareHelper({
      configDir,
      run: m.run,
      exists: m.exists,
      source: SOURCE,
      arch: "arm64",
    });
    expect(file).toBe(helperPath(configDir, helperKey(SOURCE, "arm64")));
    expect(existsSync(file)).toBe(true);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o755);
    const clang = m.calls[1];
    expect(m.calls.map((c) => c.command)).toEqual(["/usr/bin/xcode-select", "/usr/bin/clang"]);
    expect(clang?.input).toBe(SOURCE);
    expect(clang?.args.slice(0, CLANG_ARGS.length)).toEqual(CLANG_ARGS);
    expect(clang?.args.slice(CLANG_ARGS.length, CLANG_ARGS.length + 1)).toEqual(["-o"]);
    expect(clang?.args.at(-1)).toBe("-");
    expect(readdirSync(path.dirname(file))).toEqual(["deskos-desk"]);
    const again = await prepareHelper({
      configDir,
      run: m.run,
      exists: m.exists,
      source: SOURCE,
      arch: "arm64",
    });
    expect(again).toBe(file);
    expect(m.calls).toHaveLength(2);
  });

  it("removes builds of older sources, and nothing else", async () => {
    const old = path.join(helperFolder(configDir), "0123456789abcdef");
    const other = path.join(helperFolder(configDir), "notes");
    mkdirSync(old, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(old, "deskos-desk"), "old");
    const m = mac();
    await prepareHelper({ configDir, run: m.run, exists: m.exists, source: SOURCE, arch: "x64" });
    expect(readdirSync(helperFolder(configDir)).sort()).toEqual(
      [helperKey(SOURCE, "x64"), "notes"].sort(),
    );
  });

  it("asks for the Command Line Tools when they are missing", async () => {
    const m = mac({ dir: null });
    const err = await prepareHelper({ configDir, run: m.run, exists: m.exists, source: SOURCE })
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HelperError);
    expect(err).toMatchObject({ code: "tools", message: TOOLS_MESSAGE });
    expect(TOOLS_MESSAGE).toContain("xcode-select --install");
    expect(m.calls.map((c) => c.command)).toEqual(["/usr/bin/xcode-select"]);
    expect(existsSync(helperFolder(configDir))).toBe(false);
  });

  it("says why a build failed and leaves nothing half written", async () => {
    const failing = (over: Partial<RunProcessResult>, writeOut = false) =>
      mac({
        clang: (out) => {
          if (writeOut) writeFileSync(out, "partial");
          return result(over);
        },
      });
    const cases: [ReturnType<typeof mac>, string][] = [
      [
        failing(
          { code: 1, stderr: "<stdin>:3:1: error: expected ';'\n1 error generated.\n" },
          true,
        ),
        "Could not build the Mac helper: <stdin>:3:1: error: expected ';'",
      ],
      [failing({ code: null, timedOut: true }), "Building the Mac helper took too long."],
      [failing({ code: 0 }), "Could not build the Mac helper."],
    ];
    for (const [m, message] of cases) {
      const err = await prepareHelper({ configDir, run: m.run, exists: m.exists, source: SOURCE })
        .then(() => null)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HelperError);
      expect(err).toMatchObject({ code: "compile", message });
      const dir = path.dirname(helperPath(configDir, helperKey(SOURCE)));
      expect(readdirSync(dir)).toEqual([]);
    }
  });

  it("says so when clang cannot start", async () => {
    const m = mac();
    const run: Run = (command, args, o) => {
      if (command === "/usr/bin/clang") {
        return Promise.reject(new Error("could not start /usr/bin/clang: EACCES"));
      }
      return m.run(command, args, o);
    };
    await expect(
      prepareHelper({ configDir, run, exists: m.exists, source: SOURCE }),
    ).rejects.toMatchObject({
      code: "compile",
      message: "Could not build the Mac helper: could not start /usr/bin/clang: EACCES",
    });
  });
});
