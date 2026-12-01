import { existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { PackCatalog } from "@deskos/core";
import { OsKeychain } from "@deskos/keychain";
import { Daemon, DEFAULT_PORT } from "./daemon.ts";

/**
 * Where DeskOS keeps install-level config. Moves behind the OsAdapter in
 * M1-T09 (platform code belongs in adapters).
 */
export function userConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): string {
  if (env.DESKOS_HOME) return path.resolve(env.DESKOS_HOME);
  const home = os.homedir();
  if (platform === "win32")
    return path.join(env.APPDATA ?? path.join(home, "AppData", "Roaming"), "DeskOS");
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "DeskOS");
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "deskos");
}

/** The web UI build, if `pnpm build` has run. */
const WEB_DIST = path.resolve(import.meta.dirname, "..", "..", "web", "dist");

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { port: { type: "string" } },
    strict: true,
  });
  const port = values.port === undefined ? DEFAULT_PORT : Number.parseInt(values.port, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("--port must be 0 to 65535");
  const configDir = userConfigDir();
  mkdirSync(configDir, { recursive: true });
  const daemon = await Daemon.start({
    configDir,
    // DESKOS_KEYCHAIN_SERVICE keeps dev and smoke runs away from the real entries.
    keychain: new OsKeychain(
      process.env.DESKOS_KEYCHAIN_SERVICE ? { service: process.env.DESKOS_KEYCHAIN_SERVICE } : {},
    ),
    // Packs are added to the catalog as they ship (pack-swe in M2).
    catalog: new PackCatalog(),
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
