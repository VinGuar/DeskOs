import { parseArgs } from "node:util";
import { createSystemOsAdapter } from "@deskos/os-system";
import { connect, readSecret } from "./connect.ts";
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
  if (extra !== undefined) throw new Error(`${USAGE}\nThe token is asked for, not passed here.`);
  const token = values.remove
    ? null
    : await readSecret(`Token for ${connector} (not shown): `, process.stdin, process.stderr);
  if (token === "") throw new Error("no token given");
  const configDir = createSystemOsAdapter().configDir();
  const keychain = installKeychain();
  console.log(await connect({ configDir, keychain, workspace, connector, token }));
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error("deskos:", err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
