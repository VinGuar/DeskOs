import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { errorCode, type Keychain } from "@deskos/core";
import { createSystemOsAdapter } from "@deskos/os-system";
import { z } from "zod";
import { TOKEN_ACCOUNT } from "./daemon.ts";
import { installKeychain } from "./install.ts";

const USAGE = "usage: connect <workspace id> <connector id> [--remove]";

const runningSchema = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
});
const answerSchema = z.object({
  connector: z
    .object({
      config: z.object({ enabled: z.boolean() }),
      health: z.object({ status: z.string(), message: z.string().optional() }),
    })
    .optional(),
  error: z.string().optional(),
  detail: z.string().optional(),
});

export interface ConnectOptions {
  configDir: string;
  keychain: Keychain;
  workspace: string;
  connector: string;
  /** Null removes the stored one. */
  token: string | null;
}

/** Hands a connector's token to the running daemon, which seals it. Returns a line for the owner. */
export async function connect(opts: ConnectOptions): Promise<string> {
  const port = await runningPort(opts.configDir);
  const apiToken = await opts.keychain.get(TOKEN_ACCOUNT);
  if (apiToken === null) throw new Error("no DeskOS key in the keychain: start DeskOS first");
  const where = [opts.workspace, "connectors", opts.connector].map(encodeURIComponent).join("/");
  const res = await fetch(`http://127.0.0.1:${port}/api/workspaces/${where}/token`, {
    method: opts.token === null ? "DELETE" : "PUT",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    ...(opts.token === null ? {} : { body: JSON.stringify({ token: opts.token }) }),
  });
  const answer = answerSchema.parse(await res.json());
  if (!res.ok || !answer.connector) {
    throw new Error(answer.detail ?? answer.error ?? `the daemon answered ${res.status}`);
  }
  if (opts.token === null) return "Token removed.";
  if (!answer.connector.config.enabled)
    return "Token stored. The connector is turned off in config.";
  const { status, message } = answer.connector.health;
  return `Token stored. Connector status: ${status}${message === undefined ? "" : ` (${message})`}`;
}

/** The pid is checked so a file left by a crash does not send the token to whoever has the port now. */
async function runningPort(configDir: string): Promise<number> {
  const notRunning = new Error("DeskOS is not running: start it, then run this again");
  let text: string;
  try {
    text = await readFile(path.join(configDir, "daemon.json"), "utf8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") throw notRunning;
    throw err;
  }
  const { pid, port } = runningSchema.parse(JSON.parse(text));
  try {
    process.kill(pid, 0);
  } catch {
    throw notRunning;
  }
  return port;
}

/** Reads a line without showing it. From a pipe, reads everything. */
async function readSecret(prompt: string): Promise<string> {
  const { stdin, stderr } = process;
  stdin.setEncoding("utf8");
  let value = "";
  if (!stdin.isTTY) {
    for await (const chunk of stdin) value += chunk;
    return value.trim();
  }
  stderr.write(prompt);
  stdin.setRawMode(true);
  try {
    return await new Promise<string>((resolve, reject) => {
      stdin.on("end", () => reject(new Error("cancelled")));
      stdin.on("data", (chunk) => {
        for (const char of String(chunk)) {
          const code = char.charCodeAt(0);
          if (code === 3) return reject(new Error("cancelled"));
          if (code === 13 || code === 10) return resolve(value.trim());
          if (code === 8 || code === 127) value = value.slice(0, -1);
          else if (code >= 32) value += char;
        }
      });
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    stderr.write("\n");
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    options: { remove: { type: "boolean", default: false } },
    allowPositionals: true,
    strict: true,
  });
  const [workspace, connector, extra] = positionals;
  if (!workspace || !connector) throw new Error(USAGE);
  // Never as an argument: those end up in the shell's history and in process lists.
  if (extra !== undefined) throw new Error(`${USAGE}\nThe token is asked for, not passed here.`);
  const token = values.remove ? null : await readSecret(`Token for ${connector} (not shown): `);
  if (token === "") throw new Error("no token given");
  const configDir = createSystemOsAdapter().configDir();
  const keychain = installKeychain();
  console.log(await connect({ configDir, keychain, workspace, connector, token }));
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry === path.resolve(import.meta.filename)) {
  main().then(
    () => process.exit(0),
    (err: unknown) => {
      console.error("deskos:", err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
