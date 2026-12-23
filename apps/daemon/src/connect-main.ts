import { parseArgs } from "node:util";
import { createSystemOsAdapter } from "@deskos/os-system";
import {
  checkConnector,
  connect,
  howToConnect,
  readSecret,
  signInConnector,
  signOutConnector,
} from "./connect.ts";
import { installKeychain } from "./install.ts";

const USAGE = "usage: connect <workspace id> <connector id> [--remove]";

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
  if (extra !== undefined) throw new Error(`${USAGE}\nSecrets are asked for, not passed here.`);
  const configDir = createSystemOsAdapter().configDir();
  const target = { configDir, keychain: installKeychain(), workspace, connector };
  const ask = (prompt: string) => readSecret(prompt, process.stdin, process.stderr);
  const how = await howToConnect(target);
  if (how.auth === "sign_in") {
    if (values.remove) return console.log(await signOutConnector(target));
    const secret = how.hasClientSecret
      ? ""
      : await ask(`Client secret for ${connector} (not shown, Enter if there is none): `);
    const show = (url: string) =>
      console.log(`Open this page in your browser to sign in (within 5 minutes):\n\n${url}\n`);
    const clientSecret = secret === "" ? null : secret;
    return console.log(await signInConnector({ ...target, clientSecret, show }));
  }
  const { auth } = how;
  if (auth === "none") {
    if (values.remove) throw new Error("nothing is stored for this connector: edit the config");
    return console.log(await checkConnector(target));
  }
  const what = auth === "address" ? "Calendar address" : "Token";
  const token = values.remove ? null : await ask(`${what} for ${connector} (not shown): `);
  if (token === "") throw new Error(`no ${what.toLowerCase()} given`);
  console.log(await connect({ ...target, token, auth }));
}

// No process.exit: on Windows it can crash Node while a finished request's connection closes.
main().catch((err: unknown) => {
  console.error("deskos:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
