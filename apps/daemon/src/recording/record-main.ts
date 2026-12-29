import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { createSystemOsAdapter } from "@deskos/os-system";
import { isDeskOsRunning } from "../connect.ts";
import { connectorEntrySchema } from "../connectors.ts";
import { readDaemonConfig } from "../daemon.ts";
import { installKeychain } from "../install.ts";
import { recordConnector } from "./record.ts";

const USAGE = "usage: record <workspace id> <connector id>";
/** Where recordings go in the repository; `recording.test.ts` replays each one. */
const FIXTURES = path.join(import.meta.dirname, "..", "..", "fixtures", "recorded");

/**
 * Records one read of a connected connector, scrubbed, for its contract tests
 * (M4-T08 part 3, RUNBOOK "Recording a connector for tests"). DeskOS must be
 * stopped: both would renew the same sign-in.
 */
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const { positionals } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    allowPositionals: true,
    strict: true,
  });
  const [workspaceId, connectorId, extra] = positionals;
  if (!workspaceId || !connectorId || extra !== undefined) throw new Error(USAGE);
  const configDir = createSystemOsAdapter().configDir();
  if (await isDeskOsRunning(configDir)) {
    throw new Error("stop DeskOS first: it and the recording would both renew the same sign-in");
  }
  const config = await readDaemonConfig(configDir);
  const workspace = config.workspaces.find((w) => w.id === workspaceId);
  if (!workspace) throw new Error(`no workspace ${workspaceId}`);
  const raw = (workspace.connectors ?? []).find(
    (c: unknown) => (c as { id?: unknown }).id === connectorId,
  );
  if (!raw) throw new Error(`no connector ${connectorId} in workspace ${workspaceId}`);
  const entry = connectorEntrySchema.parse(raw);
  const scratchDir = await mkdtemp(path.join(tmpdir(), "deskos-record-"));
  try {
    const recording = await recordConnector({
      workspacePath: workspace.path,
      workspaceId,
      entry,
      keychain: installKeychain(),
      scratchDir,
    });
    await mkdir(FIXTURES, { recursive: true });
    const file = path.join(FIXTURES, `${entry.provider}-${entry.kind}.json`);
    await writeFile(file, `${JSON.stringify(recording, null, 2)}\n`);
    const kinds = Object.entries(recording.items).map(([k, n]) => `${n} ${k}`);
    console.log(
      `Recorded ${recording.exchanges.length} answers (${kinds.join(", ") || "no items"}).`,
    );
    console.log(`Written, scrubbed: ${file}`);
    console.log(
      "Look it over before committing it: anything about a person should read like 'summary 3'.",
    );
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

// No process.exit: on Windows it can crash Node while a finished request's connection closes.
main().catch((err: unknown) => {
  console.error("deskos:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
