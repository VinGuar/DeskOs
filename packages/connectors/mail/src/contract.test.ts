import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectorContract } from "@deskos/connector-contract";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { MailFilesConnector } from "./connector.ts";

connectorContract("mail from exported files", async () => {
  const t = makeTempDir();
  const clock = new FakeClock();
  const folder = path.join(t.dir, "mail");
  mkdirSync(folder);
  let n = 0;
  return {
    connector: new MailFilesConnector({
      id: "mail",
      folder,
      stateDir: path.join(t.dir, "state"),
      clock,
    }),
    internalDir: path.join(t.dir, ".deskos"),
    // Exported a while ago, as a file that is no longer being written.
    add: () => {
      const file = path.join(folder, `message${n}.eml`);
      writeFileSync(file, `From: sam@example.com\nSubject: Message ${n++}\n\nHello.\n`);
      const at = new Date(clock.now() - 60 * 60_000);
      utimesSync(file, at, at);
    },
    advance: (ms) => clock.advance(ms),
    cleanup: t.cleanup,
  };
});
