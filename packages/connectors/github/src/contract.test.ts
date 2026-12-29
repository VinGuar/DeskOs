import path from "node:path";
import { connectorContract, FaultyFetch } from "@deskos/connector-contract";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { GitHubClient } from "./client.ts";
import { GitHubConnector } from "./connector.ts";
import { FakeGitHub } from "./fake-github.ts";

const TOKEN = ["contract", "token", "github"].join("-");

connectorContract("GitHub", async () => {
  const t = makeTempDir();
  const clock = new FakeClock();
  const hub = new FakeGitHub();
  const faulty = new FaultyFetch(hub.fetch);
  const client = new GitHubClient({
    token: async () => TOKEN,
    fetch: faulty.fetch,
    clock,
    baseUrl: FakeGitHub.api,
  });
  let n = 1;
  return {
    connector: new GitHubConnector({ id: "gh", repositories: ["octo/app"], client, clock }),
    internalDir: path.join(t.dir, ".deskos"),
    // Each one changed a second after the last.
    add: () => {
      hub.issues.push({ id: n, updated: Math.floor(clock.now() / 1000) - 600 + n });
      n++;
    },
    fail: (fault) => faulty.fail(fault),
    advance: (ms) => clock.advance(ms),
    secret: TOKEN,
    cleanup: t.cleanup,
  };
});
