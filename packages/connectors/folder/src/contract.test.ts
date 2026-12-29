import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectorContract } from "@deskos/connector-contract";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { FolderConnector } from "./connector.ts";

connectorContract("documents from a folder", async () => {
  const t = makeTempDir();
  const clock = new FakeClock();
  const folder = path.join(t.dir, "papers");
  mkdirSync(folder);
  let n = 0;
  return {
    connector: new FolderConnector({
      id: "papers",
      folder,
      stateDir: path.join(t.dir, "state"),
      clock,
    }),
    internalDir: path.join(t.dir, ".deskos"),
    // Written a while ago, as a file that is no longer being saved.
    add: () => {
      const file = path.join(folder, `note${n++}.md`);
      writeFileSync(file, `# Note ${n}\n\nWhat was decided.\n`);
      const at = new Date(clock.now() - 60 * 60_000);
      utimesSync(file, at, at);
    },
    advance: (ms) => clock.advance(ms),
    cleanup: t.cleanup,
  };
});
