import { Writable } from "node:stream";
import { expect, it } from "vitest";
import { commandText, runCommand } from "./run-command.ts";

const node = (code: string) => [process.execPath, "-e", code];

function sink() {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  return { stream, bytes: () => Buffer.concat(chunks) };
}

async function run(argv: string[]) {
  const out = sink();
  const err = sink();
  const done = await runCommand({ argv, stdout: out.stream, stderr: err.stream });
  return { ...done, out: out.bytes(), err: err.bytes() };
}

it("passes each stream through and gives the exit code and what was printed", async () => {
  const ran = await run(
    node('process.stdout.write("one\\n", () => console.error("two")); process.exitCode = 3'),
  );
  expect(ran.code).toBe(3);
  expect(ran.out.toString()).toBe("one\n");
  expect(ran.err.toString()).toBe("two\n");
  expect(ran.output.split("\n").sort()).toEqual(["", "one", "two"]);
});

it("passes bytes on as they are, and keeps characters that come in two pieces", async () => {
  const ran = await run(
    node(
      "process.stdout.write(Buffer.from([0xff, 0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xa9])), 100)",
    ),
  );
  expect([...ran.out]).toEqual([0xff, 0xc3, 0xa9]);
  expect(ran.output).toBe("\uFFFD\u00E9");
});

it("keeps only the end of a long output, and passes on all of it", async () => {
  const ran = await run(
    node('for (let i = 0; i < 60000; i++) console.log("line " + i); console.log("the end")'),
  );
  expect(ran.out.toString().split("\n")).toHaveLength(60_002);
  expect(ran.output.length).toBeLessThanOrEqual(256_000);
  expect(ran.output.length).toBeGreaterThanOrEqual(128_000);
  expect(ran.output.endsWith("line 59999\nthe end\n")).toBe(true);
});

it("ends when nobody reads the output any more", async () => {
  const stream = new Writable({
    write(_chunk, _enc, done) {
      done(new Error("gone"));
    },
  });
  const argv = node('setInterval(() => console.log("more"), 10); setTimeout(process.exit, 8000)');
  await runCommand({ argv, stdout: stream, stderr: sink().stream });
  expect(stream.destroyed).toBe(true);
});

it("gives a code to a command that a signal ended", async () => {
  if (process.platform === "win32") return; // No signals there.
  expect((await run(node('process.kill(process.pid, "SIGKILL")'))).code).toBe(137);
});

it("says when the program is not there", async () => {
  await expect(run(["no-such-program-here"])).rejects.toThrow(/not found|ENOENT/);
});

it.each([
  [["pnpm", "test", "--run", "a/b.ts"], "pnpm test --run a/b.ts"],
  [["tool", "two words", ""], "tool 'two words' ''"],
  [["tool", "it's", "a;b", "$HOME"], String.raw`tool 'it'\''s' 'a;b' '$HOME'`],
  [["NAME=a b", "--name=a b", "EMPTY="], "NAME='a b' --name='a b' EMPTY="],
  [["cmd", String.raw`C:\a\b`], String.raw`cmd C:\a\b`],
])("writes %j as typed", (argv, text) => {
  expect(commandText(argv)).toBe(text);
});
