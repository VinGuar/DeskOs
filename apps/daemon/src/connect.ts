import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { errorCode, type Keychain } from "@deskos/core";
import { z } from "zod";
import { TOKEN_ACCOUNT } from "./daemon.ts";

const runningSchema = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
});
const connectorSchema = z.object({
  id: z.string(),
  config: z.object({ enabled: z.boolean() }),
  health: z.object({ status: z.string(), message: z.string().optional() }),
  auth: z.enum(["token", "address", "sign_in", "none"]).optional(),
});
type ConnectorAnswer = z.output<typeof connectorSchema>;
const signInSchema = z.object({
  attempt: z.number(),
  state: z.enum(["none", "waiting", "done", "failed"]),
  detail: z.string().nullable(),
  has_client_secret: z.boolean(),
  takes_client_secret: z.boolean(),
});
const errorSchema = z.object({ error: z.string().optional(), detail: z.string().optional() });
const oneSchema = z.object({ connector: connectorSchema });
const listSchema = z.object({
  connectors: z.array(connectorSchema),
  problems: z.array(z.object({ id: z.string(), problem: z.string() })),
});
const startedSchema = z.object({ attempt: z.number(), url: z.string() });
const statusSchema = z.object({ sign_in: signInSchema, connector: connectorSchema });
const signedOutSchema = z.object({ detail: z.string() });

export interface ConnectTarget {
  configDir: string;
  keychain: Keychain;
  workspace: string;
  connector: string;
}

export interface ConnectOptions extends ConnectTarget {
  /** Null removes the stored one. */
  token: string | null;
  /** What the token is. Default: a token. */
  auth?: "token" | "address";
}

/** Hands a connector's token or secret address to the running daemon, which seals it. Returns a line for the owner. */
export async function connect(opts: ConnectOptions): Promise<string> {
  const call = await daemonApi(opts);
  const what = opts.auth === "address" ? "Address" : "Token";
  if (opts.token === null) {
    await call("DELETE", "/token", oneSchema);
    return `${what} removed.`;
  }
  const { connector } = await call("PUT", "/token", oneSchema, { token: opts.token });
  return `${what} stored. ${statusLine(connector)}`;
}

/** Asks a connector how it is. Returns a line for the owner. */
export async function checkConnector(opts: ConnectTarget): Promise<string> {
  const call = await daemonApi(opts);
  return statusLine((await call("POST", "/check", oneSchema)).connector);
}

/** How this connector connects, and whether to ask for the client secret of a sign-in. */
export async function howToConnect(
  opts: ConnectTarget,
): Promise<{ auth: "token" | "address" | "none" } | { auth: "sign_in"; asksForSecret: boolean }> {
  const call = await daemonApi(opts);
  const { connectors, problems } = await call("GET", null, listSchema);
  const found = connectors.find((c) => c.id === opts.connector);
  if (!found) {
    const off = problems.find((p) => p.id === opts.connector);
    throw new Error(
      off
        ? `connector ${off.id} is off: ${off.problem}`
        : `no connector ${opts.connector} in workspace ${opts.workspace}`,
    );
  }
  if (found.auth !== "sign_in") return { auth: found.auth ?? "token" };
  const { sign_in } = await call("GET", "/sign-in", statusSchema);
  const asksForSecret = sign_in.takes_client_secret && !sign_in.has_client_secret;
  return { auth: "sign_in", asksForSecret };
}

export interface BrowserSignInOptions extends ConnectTarget {
  /** Stored first. Null: none, or the stored one stays. */
  clientSecret: string | null;
  /** Shows the owner the page to open. */
  show: (url: string) => void;
  pollMs?: number;
}

/** Signs a connector in through the owner's browser and waits for the end. Returns a line for the owner. */
export async function signInConnector(opts: BrowserSignInOptions): Promise<string> {
  const call = await daemonApi(opts);
  if (opts.clientSecret !== null) {
    await call("PUT", "/client-secret", z.unknown(), { client_secret: opts.clientSecret });
  }
  const { attempt, url } = await call("POST", "/sign-in", startedSchema);
  opts.show(url);
  for (;;) {
    const { sign_in, connector } = await call("GET", "/sign-in", statusSchema);
    if (sign_in.attempt !== attempt) {
      throw new Error("this sign-in was replaced by a newer one, or removed");
    }
    if (sign_in.state === "failed") throw new Error(sign_in.detail ?? "the sign-in failed");
    if (sign_in.state === "done") return `Signed in. ${statusLine(connector)}`;
    await sleep(opts.pollMs ?? 1000);
  }
}

/** Removes a connector's sign-in and client secret. Returns a line for the owner. */
export async function signOutConnector(opts: ConnectTarget): Promise<string> {
  const call = await daemonApi(opts);
  return (await call("DELETE", "/sign-in", signedOutSchema)).detail;
}

function statusLine({ config, health }: ConnectorAnswer): string {
  if (!config.enabled) return "The connector is turned off in config.";
  const { status, message } = health;
  return `Connector status: ${status}${message === undefined ? "" : ` (${message})`}`;
}

/** Calls about one connector. A null `part` means the workspace's list. */
type Call = <T>(
  method: string,
  part: string | null,
  schema: z.ZodType<T>,
  body?: unknown,
) => Promise<T>;

async function daemonApi(opts: ConnectTarget): Promise<Call> {
  const port = await runningPort(opts.configDir);
  const apiToken = await opts.keychain.get(TOKEN_ACCOUNT);
  if (apiToken === null) throw new Error("no DeskOS key in the keychain: start DeskOS first");
  const list = `http://127.0.0.1:${port}/api/workspaces/${encodeURIComponent(opts.workspace)}/connectors`;
  return async (method, part, schema, body) => {
    const url = part === null ? list : `${list}/${encodeURIComponent(opts.connector)}${part}`;
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer: unknown = await res.json();
    if (!res.ok) {
      const { detail, error } = errorSchema.parse(answer);
      throw new Error(detail ?? error ?? `the daemon answered ${res.status}`);
    }
    return schema.parse(answer);
  };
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

/** What is used of `process.stdin`. */
export type SecretInput = Readable & {
  isTTY?: boolean;
  setRawMode?: (on: boolean) => unknown;
};

/** Reads a line without showing it. From a pipe, reads everything. */
export async function readSecret(
  prompt: string,
  stdin: SecretInput,
  stderr: { write(text: string): unknown },
): Promise<string> {
  stdin.setEncoding("utf8");
  let value = "";
  if (!stdin.isTTY || !stdin.setRawMode) {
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
