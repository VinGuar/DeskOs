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
  auth: z.enum(["token", "address", "sign_in", "env", "none"]).optional(),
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
const envSchema = z.object({ env: z.array(z.object({ name: z.string(), is_set: z.boolean() })) });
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

/** Stores values for a connector's server, or removes them all with null. Returns a line for the owner. */
export async function setServerValues(
  opts: ConnectTarget & { values: Readonly<Record<string, string>> | null },
): Promise<string> {
  const call = await daemonApi(opts);
  if (opts.values === null) {
    await call("DELETE", "/env", oneSchema);
    return "Values removed.";
  }
  const { connector } = await call("PUT", "/env", oneSchema, { env: opts.values });
  return `Values stored. ${statusLine(connector)}`;
}

/** Asks a connector how it is. Returns a line for the owner. */
export async function checkConnector(opts: ConnectTarget): Promise<string> {
  const call = await daemonApi(opts);
  return statusLine((await call("POST", "/check", oneSchema)).connector);
}

export type HowToConnect =
  | { auth: "token" | "address" | "none" }
  | { auth: "sign_in"; asksForSecret: boolean }
  | { auth: "env"; env: readonly ServerValue[] };

/** A value a connector's server needs, and whether there is one. */
export interface ServerValue {
  readonly name: string;
  readonly is_set: boolean;
}

/** How this connector connects, and what to ask the owner for. */
export async function howToConnect(opts: ConnectTarget): Promise<HowToConnect> {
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
  if (found.auth === "env") return { auth: "env", ...(await call("GET", "/env", envSchema)) };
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

/** Whether DeskOS is running for this config folder. */
export async function isDeskOsRunning(configDir: string): Promise<boolean> {
  try {
    await runningPort(configDir);
    return true;
  } catch {
    return false;
  }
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

async function readAll(stdin: SecretInput): Promise<string> {
  stdin.setEncoding("utf8");
  let text = "";
  for await (const chunk of stdin) text += chunk;
  return text;
}

/** Reads a line without showing it. From a pipe, reads everything. */
export async function readSecret(
  prompt: string,
  stdin: SecretInput,
  stderr: { write(text: string): unknown },
): Promise<string> {
  stdin.setEncoding("utf8");
  if (!stdin.isTTY || !stdin.setRawMode) {
    return (await readAll(stdin)).trim();
  }
  let value = "";
  stderr.write(prompt);
  stdin.setRawMode(true);
  let onEnd = () => {};
  let onData = (_chunk: unknown) => {};
  try {
    return await new Promise<string>((resolve, reject) => {
      onEnd = () => reject(new Error("cancelled"));
      onData = (chunk) => {
        for (const char of String(chunk)) {
          const code = char.charCodeAt(0);
          if (code === 3) return reject(new Error("cancelled"));
          if (code === 13 || code === 10) return resolve(value.trim());
          if (code === 8 || code === 127) value = value.slice(0, -1);
          else if (code >= 32) value += char;
        }
      };
      stdin.on("end", onEnd);
      stdin.on("data", onData);
      // It is paused when something was asked before.
      stdin.resume();
    });
  } finally {
    stdin.off("end", onEnd);
    stdin.off("data", onData);
    stdin.setRawMode(false);
    stdin.pause();
    stderr.write("\n");
  }
}

/**
 * Asks for each value a connector's server needs. An empty answer keeps the
 * stored one, so only new ones come back. From a pipe, takes a line for each.
 */
export async function readServerValues(
  env: readonly ServerValue[],
  stdin: SecretInput,
  stderr: { write(text: string): unknown },
): Promise<Record<string, string>> {
  const lines = stdin.isTTY ? null : (await readAll(stdin)).split("\n");
  const values: Record<string, string> = {};
  for (const [i, { name, is_set }] of env.entries()) {
    const hint = is_set ? "not shown, Enter keeps the stored one" : "not shown";
    const value = lines
      ? (lines[i] ?? "").trim()
      : await readSecret(`${name} (${hint}): `, stdin, stderr);
    if (value !== "") values[name] = value;
    else if (!is_set) throw new Error(`no value given for ${name}`);
  }
  return values;
}
