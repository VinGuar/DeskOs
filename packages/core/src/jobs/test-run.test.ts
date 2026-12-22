import { describe, expect, it } from "vitest";
import { runTests } from "./test-run.ts";

const node = process.execPath;
const env = Object.fromEntries(
  Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
);
const opts = { cwd: process.cwd(), env };

describe("runTests", () => {
  it("passes on exit 0 and fails on anything else", async () => {
    expect(await runTests([node, "-e", "console.log('ok')"], opts)).toMatchObject({
      outcome: "passed",
      exit_code: 0,
      stdout: "ok\n",
      aborted: false,
    });
    expect(await runTests([node, "-e", "process.exit(2)"], opts)).toMatchObject({
      outcome: "failed",
      exit_code: 2,
    });
  });

  it("keeps the end of long output, where the summary is", async () => {
    const r = await runTests(
      [
        node,
        "-e",
        "for (let i = 0; i < 5000; i++) console.log('case ' + i); console.log('SUMMARY');",
      ],
      { ...opts, maxOutputBytes: 64 },
    );
    expect(r.truncated).toBe(true);
    expect(r.stdout.endsWith("SUMMARY\n")).toBe(true);
  });

  it("reports a timeout and an abort", async () => {
    const hang = [node, "-e", "setInterval(() => {}, 1000)"];
    expect(await runTests(hang, { ...opts, timeoutMs: 200 })).toMatchObject({
      outcome: "timed_out",
      aborted: false,
    });
    const controller = new AbortController();
    const running = runTests(hang, { ...opts, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    expect(await running).toMatchObject({ aborted: true });
  });

  it("never throws: an empty or missing program is an error result", async () => {
    expect(await runTests([], opts)).toMatchObject({ outcome: "error", error: "empty command" });
    const missing = await runTests(["deskos-no-such-program-0"], opts);
    expect(missing).toMatchObject({ outcome: "error", exit_code: null });
    expect(missing.error).toMatch(/deskos-no-such-program-0/);
  });
});
