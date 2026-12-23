// A small MCP server for process.test.ts, run by node with type stripping. It
// speaks the handshake revisions and has one resource per question a test asks.
//
// argv: "deaf" to go on after its input ended, "child" to run as a child of
// itself (as npx does), "both" for both, "orphan" for both with the first one
// ending soon after it started the other.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "";
if (mode === "child" || mode === "both" || mode === "orphan") {
  const args = [...process.execArgv, import.meta.filename, mode === "child" ? "" : "deaf"];
  const env = { ...process.env, TEST_LAUNCHER_PID: String(process.pid) };
  spawn(process.execPath, args, { stdio: "inherit", env });
  if (mode === "orphan") setTimeout(() => process.exit(0), 100);
} else {
  if (mode === "deaf") setInterval(() => {}, 1000);
  console.error("a log line nobody reads");
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line) as { id?: number; method: string };
    if (id === undefined) return;
    const results: Record<string, unknown> = {
      initialize: { protocolVersion: "2025-11-25", capabilities: { resources: {} } },
      "resources/list": {
        resources: [
          { uri: "test:env", name: JSON.stringify(process.env) },
          { uri: "test:pid", name: String(process.pid) },
          { uri: "test:launcher", name: process.env.TEST_LAUNCHER_PID ?? "" },
          { uri: "test:cwd", name: process.cwd() },
        ],
      },
    };
    const result = results[method];
    const answer = result ? { result } : { error: { code: -32601, message: "Method not found" } };
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...answer })}\n`);
  });
}
