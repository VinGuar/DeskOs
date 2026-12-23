// Stands in for ssh in push.test.ts: serves the bare repository named in
// DESKOS_TEST_REMOTE from this machine, whatever address was asked for, and
// writes down what was asked.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const asked = process.argv.at(-1) ?? "";
appendFileSync(process.env.DESKOS_TEST_SSH_LOG, `${process.argv.slice(2).join(" ")}\n`);
if (process.env.DESKOS_TEST_SSH_FAIL) {
  process.stderr.write(`${process.env.DESKOS_TEST_SSH_FAIL}\n`);
  process.exitCode = 255;
} else {
  const service = asked.startsWith("git-receive-pack") ? "receive-pack" : "upload-pack";
  const child = spawn("git", [service, process.env.DESKOS_TEST_REMOTE], { stdio: "inherit" });
  child.on("exit", (code) => {
    process.exitCode = code ?? 1;
  });
}
