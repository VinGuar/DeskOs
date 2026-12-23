import path from "node:path";
import { HelperError } from "@deskos/os-helper";
import { describe, expect, it } from "vitest";
import { MacHelperProcess, macStartFailure } from "./mac-helper.ts";

/** Node stands in for the helper: it echoes what it is sent. */
const ECHO = ["-e", "process.stdin.pipe(process.stdout)"];

function deferred() {
  let resolve: (file: string) => void = () => {};
  let reject: (err: unknown) => void = () => {};
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function watch(p: MacHelperProcess) {
  const seen = { out: "", exits: [] as { code: number | null; error?: Error }[] };
  p.onOutput((chunk) => {
    seen.out += chunk;
  });
  p.onErrorOutput(() => {});
  p.onExit((code, error) => seen.exits.push({ code, ...(error ? { error } : {}) }));
  return seen;
}

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("MacHelperProcess", () => {
  it("holds what is written while the helper builds, then sends it in order", async () => {
    const binary = deferred();
    const p = new MacHelperProcess(binary.promise, ECHO);
    const seen = watch(p);
    p.write("one\n");
    p.write("two\n");
    binary.resolve(process.execPath);
    await until(() => seen.out === "one\ntwo\n");
    p.write("three\n");
    await until(() => seen.out.endsWith("three\n"));
    p.kill();
    await until(() => seen.exits.length === 1);
    p.write("ignored\n");
    expect(seen.exits).toHaveLength(1);
  });

  it("ends with the build's error when the build fails", async () => {
    const binary = deferred();
    const p = new MacHelperProcess(binary.promise);
    const seen = watch(p);
    const err = new HelperError("Needs the tools.", "tools");
    binary.reject(err);
    await until(() => seen.exits.length === 1);
    expect(seen.exits).toEqual([{ code: null, error: err }]);
  });

  it("stops at once when killed while building, and never starts", async () => {
    const binary = deferred();
    const p = new MacHelperProcess(binary.promise, ECHO);
    const seen = watch(p);
    p.write("hello\n");
    p.kill();
    expect(seen.exits).toEqual([{ code: null }]);
    binary.resolve(process.execPath);
    await new Promise((r) => setTimeout(r, 200));
    expect(seen.out).toBe("");
    expect(seen.exits).toHaveLength(1);
  });

  it("ends with the error when the binary cannot start", async () => {
    const p = new MacHelperProcess(
      Promise.resolve(path.join(process.cwd(), "no-such-helper", "deskos-desk")),
    );
    const seen = watch(p);
    await until(() => seen.exits.length === 1);
    expect(seen.exits[0]?.error?.message).toMatch(/ENOENT/);
  });
});

describe("macStartFailure", () => {
  it("passes on why the build failed", () => {
    const tools = new HelperError("Install the tools.", "tools");
    expect(macStartFailure(null, "", tools)).toBe("Install the tools.");
    const compile = new HelperError("Could not build the Mac helper: x", "compile");
    expect(macStartFailure(null, "", compile)).toBe("Could not build the Mac helper: x");
  });

  it("explains a helper with no screen to talk to", () => {
    expect(
      macStartFailure(
        6,
        "_RegisterApplication(), FAILED TO establish the default connection to the WindowServer",
      ),
    ).toBe(
      "The Mac helper could not reach the screen. DeskOS arranges windows only when it runs in your logged-in session, not over SSH.",
    );
  });

  it("says what it printed, else how it ended", () => {
    expect(macStartFailure(1, "dyld: Library not loaded\nmore")).toBe(
      "The Mac helper stopped while starting: dyld: Library not loaded",
    );
    expect(macStartFailure(1, "")).toBe("The Mac helper stopped while starting (exit 1).");
    expect(macStartFailure(null, "")).toBe("The Mac helper stopped while starting.");
    expect(macStartFailure(null, "", new Error("spawn EACCES"))).toBe(
      "The Mac helper stopped while starting: spawn EACCES",
    );
  });
});
