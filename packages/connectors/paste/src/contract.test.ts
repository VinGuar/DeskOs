import path from "node:path";
import { connectorContract } from "@deskos/connector-contract";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { PasteConnector } from "./connector.ts";

for (const kind of ["email", "chat"] as const) {
  connectorContract(`pasted ${kind}`, async () => {
    const t = makeTempDir();
    const clock = new FakeClock();
    const connector = new PasteConnector({
      id: "pasted",
      kind,
      stateDir: path.join(t.dir, "state"),
      clock,
    });
    let n = 0;
    return {
      connector,
      internalDir: path.join(t.dir, ".deskos"),
      add: async () => {
        await connector.add({ text: `Pasted text number ${n++}.` });
      },
      advance: (ms) => clock.advance(ms),
      cleanup: t.cleanup,
    };
  });
}
