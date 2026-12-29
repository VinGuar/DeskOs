import path from "node:path";
import { connectorContract } from "@deskos/connector-contract";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { McpClient } from "./client.ts";
import { McpBridgeConnector } from "./connector.ts";
import { legacyServer, modernServer, type Said } from "./fake-server.ts";

for (const [era, server] of [
  ["modern", modernServer],
  ["older", legacyServer],
] as const) {
  connectorContract(`MCP server (${era})`, async () => {
    const t = makeTempDir();
    const clock = new FakeClock();
    const notes = new Map<string, string>();
    const client = new McpClient({
      clock,
      tools: [],
      start: () =>
        server((asked): Said => {
          if (asked.method === "resources/list") {
            return { result: { resources: [...notes.keys()].map((uri) => ({ uri, name: uri })) } };
          }
          if (asked.method === "resources/read") {
            const uri = String(asked.params.uri);
            return { result: { contents: [{ uri, text: notes.get(uri) ?? "" }] } };
          }
          return { result: { tools: [] } };
        }),
    });
    return {
      connector: new McpBridgeConnector({
        id: "bridge",
        client,
        calls: [],
        stateDir: path.join(t.dir, "state"),
        clock,
      }),
      internalDir: path.join(t.dir, ".deskos"),
      add: () => {
        notes.set(`note://${notes.size}`, `Note number ${notes.size}.`);
      },
      advance: (ms) => clock.advance(ms),
      cleanup: async () => {
        await client.close?.();
        t.cleanup();
      },
    };
  });
}
