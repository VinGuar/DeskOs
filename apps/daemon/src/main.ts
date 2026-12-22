import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { PackCatalog } from "@deskos/core";
import { OsKeychain } from "@deskos/keychain";
import { createSystemOsAdapter } from "@deskos/os-system";
import { swePack } from "@deskos/pack-swe";
import { Daemon, DEFAULT_PORT } from "./daemon.ts";

/** The web UI build, if `pnpm build` has run. */
const WEB_DIST = path.resolve(import.meta.dirname, "..", "..", "web", "dist");

async function main(): Promise<void> {
  // pnpm 9 passes the `--` in `pnpm start -- --port 0` through to the script.
  const argv = process.argv.slice(2);
  const { values } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    options: { port: { type: "string" } },
    strict: true,
  });
  const port = values.port === undefined ? DEFAULT_PORT : Number.parseInt(values.port, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("--port must be 0 to 65535");
  const configDir = createSystemOsAdapter().configDir();
  mkdirSync(configDir, { recursive: true });
  const daemon = await Daemon.start({
    configDir,
    // DESKOS_KEYCHAIN_SERVICE keeps dev and smoke runs away from the real entries.
    keychain: new OsKeychain(
      process.env.DESKOS_KEYCHAIN_SERVICE ? { service: process.env.DESKOS_KEYCHAIN_SERVICE } : {},
    ),
    // Packs a workspace may enable by id in config.json (`"packs": ["swe"]`).
    catalog: new PackCatalog([swePack]),
    port,
    ...(existsSync(WEB_DIST) ? { staticDir: WEB_DIST } : {}),
    onError: (err) => console.error("deskos:", err instanceof Error ? err.message : err),
  });
  console.log(`DeskOS daemon listening on ${daemon.url}`);
  // The token goes only to an interactive terminal, never to a log file.
  if (process.stdout.isTTY) console.log(`Open: ${daemon.url}/#token=${daemon.token}`);
  const shutdown = () => {
    daemon.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry === path.resolve(import.meta.filename)) {
  main().catch((err: unknown) => {
    console.error("deskos: failed to start:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
