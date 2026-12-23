import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { HelperClient, type HelperProcess } from "@deskos/os-helper";
import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import {
  EXIT_NO_DISPLAY,
  EXIT_NO_XLIB,
  HELPER_FILE,
  linuxStartFailure,
  NO_PYTHON_MESSAGE,
  spawnPythonHelper,
} from "./python.ts";

/** Node stands in for the helper: it echoes what it is sent. */
const ECHO = ["-e", "process.stdin.pipe(process.stdout)"];

function watch(p: HelperProcess) {
  const seen = { out: "", err: "", exits: [] as { code: number | null; error?: Error }[] };
  p.onOutput((chunk) => {
    seen.out += chunk;
  });
  p.onErrorOutput((chunk) => {
    seen.err += chunk;
  });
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

describe("linuxStartFailure", () => {
  it("names what keeps the helper from starting", () => {
    const missing = Object.assign(new Error("spawn python3 ENOENT"), { code: "ENOENT" });
    expect(linuxStartFailure(null, "", missing)).toBe(NO_PYTHON_MESSAGE);
    expect(linuxStartFailure(EXIT_NO_DISPLAY, "Cannot open the X display :9.\n")).toBe(
      "DeskOS could not reach the X display. It arranges windows only in a graphical session (X11).",
    );
    expect(linuxStartFailure(EXIT_NO_XLIB, "libX11 is not installed.\n")).toMatch(
      /^DeskOS could not load libX11/,
    );
    expect(linuxStartFailure(1, "\n  Traceback (most recent call last):\n  x\n")).toBe(
      "The Linux helper stopped while starting: Traceback (most recent call last):",
    );
    expect(linuxStartFailure(1, "")).toBe("The Linux helper stopped while starting (exit 1).");
    expect(linuxStartFailure(null, "")).toBe("The Linux helper stopped while starting.");
    expect(linuxStartFailure(null, "", new Error("EACCES"))).toBe(
      "The Linux helper stopped while starting: EACCES",
    );
  });
});

describe("spawnPythonHelper", () => {
  it("ships the helper script next to the adapter", () => {
    expect(existsSync(HELPER_FILE)).toBe(true);
  });

  it("talks over stdin and stdout, and reports one exit", async () => {
    const p = spawnPythonHelper(process.execPath, process.env, ECHO);
    const seen = watch(p);
    p.write("one\n");
    await until(() => seen.out === "one\n");
    p.kill();
    await until(() => seen.exits.length === 1);
    p.write("ignored\n");
    expect(seen.exits).toHaveLength(1);
  });

  it("reports a missing python3 as a start error", async () => {
    const p = spawnPythonHelper("/nonexistent/python3", process.env);
    const seen = watch(p);
    await until(() => seen.exits.length === 1);
    expect(seen.exits[0]?.code).toBeNull();
    expect(seen.exits[0]?.error).toMatchObject({ code: "ENOENT" });
  });

  // Real python3 only on Linux: elsewhere `python3` can be a stub that offers to install it.
  const python =
    process.platform === "linux" && spawnSync("python3", ["--version"]).status === 0
      ? "python3"
      : null;
  it.skipIf(python === null)("stops with a clear reason when there is no X display", async () => {
    const env = { ...process.env };
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    const client = new HelperClient({
      name: "Linux helper",
      spawn: () => spawnPythonHelper(python ?? "python3", env),
      clock: new FakeClock(),
      readyTimeoutMs: 30_000,
      onEvent: () => {},
      onExit: () => {},
      startFailure: linuxStartFailure,
    });
    await expect(client.ready).rejects.toThrow(/could not (reach the X display|load libX11)/);
  });
});
