import path from "node:path";
import { connectorContract, FaultyFetch } from "@deskos/connector-contract";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { GraphClient, type HttpFetch } from "./client.ts";
import { FakeOutlook } from "./fake-outlook.ts";
import { FakeOutlookCalendar } from "./fake-outlook-calendar.ts";
import { OutlookConnector } from "./outlook.ts";
import { OutlookCalendarConnector } from "./outlook-calendar.ts";

const TOKEN = ["contract", "token", "graph"].join("-");
const DAY = 86_400_000;

function world(fetch: HttpFetch) {
  const t = makeTempDir();
  const clock = new FakeClock();
  const faulty = new FaultyFetch(fetch);
  return {
    clock,
    client: new GraphClient({ token: async () => TOKEN, fetch: faulty.fetch, clock }),
    stateDir: path.join(t.dir, "state"),
    internalDir: path.join(t.dir, ".deskos"),
    fail: (fault: Parameters<FaultyFetch["fail"]>[0]) => faulty.fail(fault),
    advance: (ms: number) => clock.advance(ms),
    secret: TOKEN,
    cleanup: t.cleanup,
  };
}

connectorContract("Outlook mail", async () => {
  const outlook = new FakeOutlook();
  const { clock, client, stateDir, ...rest } = world(outlook.fetch);
  let n = 0;
  return {
    ...rest,
    connector: new OutlookConnector({ id: "mail", client, stateDir, clock }),
    add: () =>
      outlook.add({ id: `m${n++}`, receivedDateTime: new Date(clock.now() - DAY).toISOString() }),
  };
});

connectorContract("Outlook calendar", async () => {
  const outlook = new FakeOutlookCalendar();
  const { clock, client, stateDir, ...rest } = world(outlook.fetch);
  let n = 0;
  return {
    ...rest,
    connector: new OutlookCalendarConnector({ id: "cal", client, stateDir, clock }),
    add: () => {
      const from = clock.now() + DAY;
      outlook.put({ id: `e${n++}`, from, to: from + DAY / 24 });
    },
  };
});
