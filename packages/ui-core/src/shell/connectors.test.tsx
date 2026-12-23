import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type ConnectorView,
  DaemonClient,
  DaemonError,
  type SyncStatusView,
} from "../api/client.ts";
import { PanelRegistry } from "../panels/registry.ts";
import { App } from "./App.tsx";
import {
  type ConnectorsState,
  ConnectorsView,
  connectorErrorText,
  factsOf,
  needsConnecting,
  standing,
} from "./connectors.tsx";

const NOW = Date.parse("2026-01-02T10:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

const connector = (
  sync: Partial<SyncStatusView> = {},
  more: Partial<ConnectorView> = {},
): ConnectorView => ({
  id: "mail",
  kind: "email",
  provider: "post",
  label: "Post office",
  auth: "token",
  effective: ["read"],
  health: { status: "ok" },
  config: { enabled: true },
  sync: {
    every_minutes: 10,
    next_at: at(6),
    running: false,
    last_ok_at: at(-4),
    more: false,
    error: null,
    items: 12,
    ...sync,
  },
  ...more,
});

const failed = (
  kind: "unauthorized" | "rate_limited" | "error",
  message: string = kind,
): Partial<SyncStatusView> => ({
  error: { kind, message, at: at(-1), retry_at: new Date(Date.now() + 600_000).toISOString() },
});

const render = (p: Partial<ConnectorsState>, paused = false): string =>
  renderToString(
    <ConnectorsView
      state={{ connectors: [], problems: [], busy: null, error: null, ...p }}
      workspaceId="w"
      paused={paused}
      onSync={() => {}}
    />,
  );

describe("standing", () => {
  it("names where a connector stands", () => {
    const cases: [ConnectorView, string][] = [
      [connector(), "Up to date"],
      [connector({ more: true }), "More to read"],
      [connector({ last_ok_at: null }), "Not synced yet"],
      [connector({ every_minutes: null }), "Not read"],
      [connector(failed("unauthorized")), "Not connected"],
      [connector(failed("rate_limited")), "Waiting"],
      [connector(failed("error")), "Not working"],
      [connector({ ...failed("error"), running: true }), "Syncing"],
      [connector(failed("error"), { config: { enabled: false } }), "Off"],
      // A check failed after the last good sync.
      [connector({}, { health: { status: "unauthorized" } }), "Not connected"],
      [connector({}, { health: { status: "error" } }), "Not working"],
      [connector({}, { health: { status: "degraded" } }), "Partly working"],
      // Reading was turned off since: what failed then says nothing now.
      [connector({ ...failed("error"), every_minutes: null }), "Not read"],
    ];
    for (const [c, label] of cases) expect(standing(c).label).toBe(label);
  });

  it("counts one that must be connected, also while it is tried again", () => {
    expect(needsConnecting(connector({ ...failed("unauthorized"), running: true }))).toBe(true);
    expect(needsConnecting(connector(failed("error")))).toBe(false);
    expect(needsConnecting(connector(failed("unauthorized"), { config: { enabled: false } }))).toBe(
      false,
    );
  });
});

describe("factsOf", () => {
  it("says when it was synced, what is kept, and what comes next", () => {
    expect(factsOf(connector(), false, NOW)).toBe(
      "Last synced 4 min ago. 12 items kept. Next sync in 6 min.",
    );
    expect(factsOf(connector(), true, NOW)).toBe("Last synced 4 min ago. 12 items kept. Paused.");
    expect(factsOf(connector({ last_ok_at: null, items: 0, running: true }), false, NOW)).toBe("");
    expect(factsOf(connector({}, { effective: ["read", "act"] }), false, NOW)).toContain(
      "only after you approve it.",
    );
    expect(factsOf(connector({ items: 1 }, { config: { enabled: false } }), false, NOW)).toBe(
      "Turned off in config.json. Last synced 4 min ago. 1 item kept.",
    );
  });
});

describe("ConnectorsView", () => {
  it("shows a message as plain text, and how to connect", () => {
    const html = render({ connectors: [connector(failed("unauthorized", "<b>Expired</b>"))] });
    expect(html).toContain("&lt;b&gt;Expired&lt;/b&gt;");
    expect(html).toContain("connect -- w mail");
    expect(html).not.toMatch(/\sstyle="/);
    const other = render({ connectors: [connector(failed("error", "It broke"))] });
    expect(other).toContain("It broke");
    expect(other).not.toContain("connect --");
  });

  it("offers a sync only when one would ask the source", () => {
    const disabled = /<button[^>]*disabled=""[^>]*>Sync now/;
    expect(render({ connectors: [connector()] })).toContain("Sync now");
    expect(render({ connectors: [connector()] })).not.toMatch(disabled);
    expect(render({ connectors: [connector()] }, true)).toMatch(disabled);
    expect(render({ connectors: [connector()], busy: "mail" })).toMatch(disabled);
    expect(render({ connectors: [connector(failed("rate_limited"))] })).toMatch(disabled);
    expect(render({ connectors: [connector({ every_minutes: null })] })).not.toContain("Sync now");
  });

  it("says when there is none, and lists entries that cannot be used", () => {
    expect(render({})).toContain("No connectors yet");
    expect(render({ connectors: null })).toContain("Loading");
    const problem = { id: "cal", kind: "calendar", provider: "ics", problem: "no such file" };
    const html = render({ problems: [problem] });
    expect(html).toContain("no such file");
    expect(html).not.toContain("No connectors yet");
    const down = render({ connectors: null, error: "The daemon did not answer." });
    expect(down).toContain("did not answer");
    expect(down).not.toContain("Loading");
  });

  it("is a view of the shell, and the sidebar counts what is not connected", () => {
    const html = renderToString(
      <App
        client={new DaemonClient({ baseUrl: "", token: "t" })}
        stream={null}
        registry={new PanelRegistry()}
        initial={{
          workspaces: [{ id: "w", name: "Day job", type: "employer" }],
          current: "w",
          view: "connectors",
          connectors: { connectors: [connector(), connector(failed("unauthorized"))] },
        }}
      />,
    );
    expect(html).toContain("Post office");
    expect(html).toContain("1 not connected");
  });
});

describe("connectorErrorText", () => {
  it("explains each refusal", () => {
    const text = (status: number, code: string) =>
      connectorErrorText(new DaemonError(status, code));
    expect(text(409, "paused")).toContain("paused");
    expect(text(409, "not_read")).toContain("turned off");
    expect(text(404, "unknown_connector")).toContain("Reload");
    expect(text(0, "network")).toContain("did not answer");
    expect(text(500, "odd")).toBe("Request failed (odd).");
    expect(connectorErrorText(new Error("x"))).toBe("Request failed.");
  });
});

it("asks the daemon for a sync", async () => {
  const seen: string[] = [];
  const client = new DaemonClient({
    baseUrl: "",
    token: "t",
    fetch: (async (url: string, init: RequestInit) => {
      seen.push(`${init.method} ${url}`);
      return new Response(JSON.stringify({ started: true }), { status: 202 });
    }) as typeof fetch,
  });
  await client.syncConnector("w", "a/b");
  expect(seen).toEqual(["POST /api/workspaces/w/connectors/a%2Fb/sync"]);
});
