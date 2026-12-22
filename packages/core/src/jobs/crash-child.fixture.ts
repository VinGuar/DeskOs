// Child process for the F1 AC2 kill test in job-manager.test.ts. Runs one job
// with the real runner and prints "running <job id>" once the agent has
// started, then waits to be killed. Node runs it with type stripping, so it
// imports source files directly and nothing from testkit.
//
// argv: <workspace root> <fake claude bin> <scenario path>
import path from "node:path";
import { ClaudeCodeRunner } from "../agents/agent-runner.ts";
import { ApprovalGate } from "../approvals/approval-gate.ts";
import { AuditLog } from "../audit/audit-log.ts";
import { JobRepository } from "../entities/jobs.ts";
import { type BusEvent, EventBus } from "../events/bus.ts";
import { ScratchSandboxProvider } from "../sandbox/sandbox.ts";
import { JobManager } from "./job-manager.ts";

const [workspaceRoot, fakeBin, scenario] = process.argv.slice(2) as [string, string, string];
const internalDir = path.join(workspaceRoot, ".deskos");
const workspaceId = "w";
const audit = new AuditLog({ internalDir, workspaceId });
const approvals = new ApprovalGate({ internalDir, workspaceId, audit });
await approvals.start();
const bus = new EventBus();
const jobs = new JobRepository({ internalDir, workspaceId });
const scratch = new ScratchSandboxProvider();
const manager = new JobManager({
  workspaceId,
  internalDir,
  workspaceRoot,
  jobs,
  audit,
  approvals,
  runner: new ClaudeCodeRunner({
    command: process.execPath,
    prefixArgs: [fakeBin],
    env: { FAKE_CLAUDE_SCENARIO: scenario },
  }),
  providers: (id) => (id === "core.scratch" ? scratch : undefined),
  bus,
});
await manager.start();
const job = await manager.create({
  title: "Long task",
  instructions: "Work for a while.",
  source: "test",
  provider: "core.scratch",
});
bus.subscribe("job.state", (e: BusEvent) => {
  const p = e.payload as { job_id: string; to: string };
  if (p.job_id !== job.id || p.to !== "running") return;
  // Wait until the agent's first event (with its session id) is on disk.
  const poll = setInterval(async () => {
    if ((await jobs.get(job.id))?.session_id) {
      clearInterval(poll);
      process.stdout.write(`running ${job.id}\n`);
    }
  }, 20);
});
setInterval(() => {}, 1 << 30);
