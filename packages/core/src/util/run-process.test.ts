import { describe, expect, it } from "vitest";
import { runProcess, SpawnError } from "./run-process.ts";

const node = process.execPath;
const script = (code: string) => ["-e", code];

describe("runProcess", () => {
  it("captures output and the exit code without a shell", async () => {
    const r = await runProcess(
      node,
      script("process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"),
    );
    expect(r).toMatchObject({
      code: 3,
      stdout: "out",
      stderr: "err",
      truncated: false,
      timedOut: false,
    });
  });

  it("passes arguments literally, so shell syntax is inert", async () => {
    const tricky = "a b; echo pwned && $(whoami) | `id` > x";
    const r = await runProcess(node, [...script("process.stdout.write(process.argv[1])"), tricky]);
    expect(r.stdout).toBe(tricky);
  });

  it("feeds stdin, respects cwd and env", async () => {
    const r = await runProcess(
      node,
      script(
        "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(d+'|'+process.cwd()+'|'+process.env.DESKOS_T))",
      ),
      { input: "hi", cwd: process.cwd(), env: { ...process.env, DESKOS_T: "v" } },
    );
    expect(r.stdout).toBe(`hi|${process.cwd()}|v`);
  });

  it("keeps the end of an over-long stream when asked", async () => {
    const r = await runProcess(
      node,
      script("for (let i = 0; i < 2000; i++) process.stdout.write('line ' + i + '\\n');"),
      { maxOutputBytes: 100, keep: "tail" },
    );
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.stdout)).toBe(100);
    expect(r.stdout.endsWith("line 1999\n")).toBe(true);
  });

  it("caps output per stream", async () => {
    const r = await runProcess(node, script("process.stdout.write('x'.repeat(5000))"), {
      maxOutputBytes: 100,
    });
    expect(r.stdout).toHaveLength(100);
    expect(r.truncated).toBe(true);
  });

  it("kills on timeout and on abort", async () => {
    const slow = script("setTimeout(()=>{}, 60000)");
    const t = await runProcess(node, slow, { timeoutMs: 200 });
    expect(t).toMatchObject({ timedOut: true, code: null });
    const controller = new AbortController();
    const running = runProcess(node, slow, { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    expect(await running).toMatchObject({ aborted: true });
    const pre = new AbortController();
    pre.abort();
    expect(await runProcess(node, slow, { signal: pre.signal })).toMatchObject({ aborted: true });
  });

  it("rejects with SpawnError when the program does not exist", async () => {
    await expect(runProcess("deskos-no-such-program-xyz", [])).rejects.toBeInstanceOf(SpawnError);
  });
});
