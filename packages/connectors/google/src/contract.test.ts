import path from "node:path";
import { connectorContract, FaultyFetch } from "@deskos/connector-contract";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { GoogleCalendarConnector } from "./calendar.ts";
import { GoogleClient, type HttpFetch } from "./client.ts";
import { DriveConnector } from "./drive.ts";
import { FakeCalendar } from "./fake-calendar.ts";
import { FakeDrive } from "./fake-drive.ts";
import { FakeGmail } from "./fake-gmail.ts";
import { GmailConnector } from "./gmail.ts";

const TOKEN = ["contract", "token", "google"].join("-");

function world<S>(service: S, fetchOf: (s: S) => HttpFetch) {
  const t = makeTempDir();
  const clock = new FakeClock();
  const faulty = new FaultyFetch(fetchOf(service));
  const client = new GoogleClient({ token: async () => TOKEN, fetch: faulty.fetch, clock });
  return {
    client,
    clock,
    advance: (ms: number) => clock.advance(ms),
    internalDir: path.join(t.dir, ".deskos"),
    fail: (f: Parameters<FaultyFetch["fail"]>[0]) => faulty.fail(f),
    secret: TOKEN,
    cleanup: t.cleanup,
  };
}

connectorContract("Google Calendar", async () => {
  const google = new FakeCalendar();
  const { client, clock, ...rest } = world(google, (g) => g.fetch);
  let n = 0;
  return {
    ...rest,
    connector: new GoogleCalendarConnector({ id: "gcal", client, clock }),
    add: () => google.put("me@example.com", { id: `event${n++}`, summary: "Planning" }),
  };
});

connectorContract("Gmail", async () => {
  const google = new FakeGmail();
  const { client, clock, ...rest } = world(google, (g) => g.fetch);
  let n = 0;
  return {
    ...rest,
    connector: new GmailConnector({ id: "mail", client, clock }),
    add: () => google.add({ id: `msg${n++}` }),
  };
});

connectorContract("Google Docs", async () => {
  const google = new FakeDrive();
  const { client, clock, ...rest } = world(google, (g) => g.fetch);
  let n = 0;
  return {
    ...rest,
    connector: new DriveConnector({ id: "docs", client, clock }),
    add: () => google.put({ id: `doc${n++}`, text: "Notes" }),
  };
});
