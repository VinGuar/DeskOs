import path from "node:path";
import { HelperClient, type HelperProcess } from "@deskos/os-helper";
import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { FakeWindowsDesk } from "./fake-desk.ts";
import { BOOTSTRAP, powershellPath, windowsStartFailure } from "./powershell.ts";

function start(spawn: () => HelperProcess) {
  return new HelperClient({
    name: "Windows helper",
    spawn,
    clock: new FakeClock(),
    readyTimeoutMs: 30_000,
    onEvent: () => {},
    onExit: () => {},
    startFailure: windowsStartFailure,
  }).ready;
}

describe("windowsStartFailure", () => {
  it("names what keeps PowerShell from starting the helper", async () => {
    const constrained = new FakeWindowsDesk();
    constrained.startMode = "constrained";
    await expect(start(constrained.spawn)).rejects.toThrow(/Constrained Language mode/);

    const crash = new FakeWindowsDesk();
    crash.startMode = "crash";
    await expect(start(crash.spawn)).rejects.toThrow(
      "The Windows helper stopped while starting: Add-Type : Cannot add type. Compilation errors occurred.",
    );

    const missing = Object.assign(new Error("spawn powershell.exe ENOENT"), { code: "ENOENT" });
    expect(windowsStartFailure(null, "", missing)).toMatch(/^Windows PowerShell was not found/);
    expect(windowsStartFailure(1, "")).toBe("The Windows helper stopped while starting.");
    expect(windowsStartFailure(1, "\r\n  first problem  \r\nAt line:1\r\n")).toBe(
      "The Windows helper stopped while starting: first problem",
    );
  });
});

describe("how the helper starts", () => {
  it("runs Windows PowerShell from the Windows folder, never from PATH", () => {
    expect(powershellPath({ SystemRoot: "D:\\Win" })).toBe(
      path.win32.join("D:\\Win", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    );
    expect(powershellPath({})).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });

  it("passes no double quotes, which PowerShell's command line would mangle", () => {
    expect(BOOTSTRAP).not.toContain('"');
    expect(BOOTSTRAP).toContain("LanguageMode -ne 'FullLanguage'){exit 3}");
  });
});
