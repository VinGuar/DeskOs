import path from "node:path";
import { connectorContract, FaultyFetch } from "@deskos/connector-contract";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { SlackClient } from "./client.ts";
import { SlackConnector } from "./connector.ts";
import { FakeSlack } from "./fake-slack.ts";

const TOKEN = ["contract", "token", "slack"].join("-");

connectorContract("Slack", async () => {
  const t = makeTempDir();
  const clock = new FakeClock();
  const slack = new FakeSlack();
  slack.chats.push({ id: "C01", name: "general" });
  // Slack refuses a token with a 200 and its own word for it.
  const faulty = new FaultyFetch(slack.fetch, {
    unauthorized: () => Response.json({ ok: false, error: "invalid_auth" }),
  });
  const client = new SlackClient({ token: async () => TOKEN, fetch: faulty.fetch, clock });
  return {
    connector: new SlackConnector({ id: "chat", client, clock, channels: ["#general"] }),
    internalDir: path.join(t.dir, ".deskos"),
    // A new message is said after the last look.
    add: () => {
      clock.advance(60_000);
      slack.say("C01", { ts: `${Math.floor(clock.now() / 1000)}.000100` });
    },
    fail: (fault) => faulty.fail(fault),
    advance: (ms) => clock.advance(ms),
    secret: TOKEN,
    cleanup: t.cleanup,
  };
});
