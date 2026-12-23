import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type ConnectorView,
  DaemonClient,
  DaemonError,
  type SignInStatusView,
  type SyncStatusView,
} from "../api/client.ts";
import { PanelRegistry } from "../panels/registry.ts";
import { App } from "./App.tsx";
import {
  type ConnectorsState,
  ConnectorsView,
  connectedNotice,
  connectorErrorText,
  disconnectQuestion,
  factsOf,
  needsConnecting,
  signInNotice,
  standing,
  wayOf,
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
  has_secret: true,
  has_client_secret: null,
  values: null,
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
      state={{
        connectors: [],
        problems: [],
        busy: null,
        error: null,
        notice: null,
        signingIn: {},
        ...p,
      }}
      paused={paused}
      actions={{
        sync: async () => {},
        connect: async () => true,
        setValues: async () => true,
        signIn: async () => {},
        stopWaiting: () => {},
        disconnect: async () => {},
      }}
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

describe("connecting", () => {
  it("a good check after a refusal counts, an older one does not", () => {
    const checked = (minutes: number) =>
      connector(failed("unauthorized"), { health: { status: "ok", checked_at: at(minutes) } });
    expect(standing(checked(0)).label).toBe("Up to date");
    expect(standing(checked(-2)).label).toBe("Not connected");
    // It says nothing about another failure.
    const broken = connector(failed("error"), { health: { status: "ok", checked_at: at(0) } });
    expect(standing(broken).label).toBe("Not working");
  });

  it("says how it went", () => {
    const checked = (status: string, message?: string, enabled = true) => ({
      id: "mail",
      health: { status, ...(message ? { message } : {}) },
      config: { enabled },
    });
    expect(connectedNotice(checked("ok"), false)).toEqual({
      id: "mail",
      tone: "ok",
      text: "Connected.",
    });
    expect(connectedNotice(checked("ok"), true).text).toContain("once automation is resumed");
    expect(connectedNotice(checked("unauthorized", "Refused"), false)).toMatchObject({
      tone: "warn",
      text: "Saved, but it does not work yet: Refused",
    });
    expect(connectedNotice(checked("unknown", undefined, false), false).text).toContain(
      "turned off",
    );
  });

  it("says what disconnecting deletes", () => {
    const question = (more: Partial<ConnectorView>, items: number) => {
      const way = wayOf(connector({}, more));
      return way && disconnectQuestion(way, items);
    };
    expect(question({}, 0)).toBe("Delete the stored token? Nothing changes at the service.");
    expect(question({ auth: "address" }, 1)).toBe(
      "Delete the stored address and the 1 item kept from it? Nothing changes at the service.",
    );
    expect(question({ auth: "sign_in", has_client_secret: true }, 2)).toBe(
      "Delete the stored sign-in and client secret and the 2 items kept from it? DeskOS also ends the sign-in at the service, where that is possible.",
    );
    expect(question({ auth: "none" }, 0)).toBeNull();
  });

  it("one with nothing stored counts as not connected before anything asked it", () => {
    const fresh = { has_secret: false, health: { status: "unknown" } };
    const never = { last_ok_at: null, items: 0 };
    expect(needsConnecting(connector(never, fresh))).toBe(true);
    expect(needsConnecting(connector(never, { ...fresh, auth: "none" }))).toBe(false);
    expect(needsConnecting(connector(never, { ...fresh, has_secret: true }))).toBe(false);
  });

  it("says how a sign-in ended, and nothing while it is open", () => {
    const status = (state: SignInStatusView["sign_in"]["state"], detail: string | null = null) => ({
      sign_in: { attempt: 3, state, detail },
      connector: { id: "mail", health: { status: "ok" }, config: { enabled: true } },
    });
    expect(signInNotice(status("waiting"), 3, false)).toBeNull();
    expect(signInNotice(status("done"), 3, false)).toMatchObject({
      tone: "ok",
      text: "Connected.",
    });
    expect(signInNotice(status("failed", "it was declined"), 3, false)).toMatchObject({
      tone: "danger",
      text: "Not signed in: it was declined",
    });
    expect(signInNotice(status("done"), 2, false)).toMatchObject({ tone: "warn" });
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
  it("asks for what connects one, hidden, and offers to disconnect only what is stored", () => {
    const none = { has_secret: false };
    const fresh = render({ connectors: [connector(failed("unauthorized"), none)] });
    expect(fresh).toMatch(/<input[^>]*type="password"/);
    expect(fresh).toContain("Token</span>");
    expect(fresh).not.toContain("Disconnect");
    const address = connector(failed("unauthorized"), { ...none, auth: "address" });
    expect(render({ connectors: [address] })).toContain("Secret address</span>");
    const good = render({ connectors: [connector()] });
    expect(good).not.toContain("<input");
    expect(good).toContain("Replace token");
    expect(good).toContain("Disconnect");
    const off = render({ connectors: [connector({}, { config: { enabled: false } })] });
    expect(off).not.toContain("Replace token");
    expect(off).toContain("Disconnect");
    const folder = render({ connectors: [connector({}, { ...none, auth: "none" })] });
    expect(folder).not.toContain("Disconnect");
  });

  it("shows what came of it at that connector", () => {
    const notice = { id: "mail", tone: "danger" as const, text: "It was refused." };
    expect(render({ connectors: [connector()], notice })).toContain("It was refused.");
    expect(render({ connectors: [connector()], notice: { ...notice, id: "other" } })).not.toContain(
      "It was refused.",
    );
  });

  it("asks for a client secret only where one is taken, and needs none", () => {
    const signsIn = (has_client_secret: boolean | null) =>
      render({
        connectors: [connector(failed("unauthorized"), { auth: "sign_in", has_client_secret })],
      });
    expect(signsIn(null)).toContain("Sign in</button>");
    expect(signsIn(null)).not.toContain("<input");
    expect(signsIn(false)).toContain("Client secret</span>");
    expect(signsIn(false)).not.toContain("required");
    expect(signsIn(false)).toContain("Leave it empty if there is none.");
    expect(signsIn(true)).toContain("Client secret (stored)</span>");
    const good = connector({}, { auth: "sign_in", has_client_secret: true });
    expect(render({ connectors: [good] })).toContain("Sign in again</button>");
  });

  it("while a sign-in is open, shows its page again and no form", () => {
    const html = render({
      connectors: [connector(failed("unauthorized"), { auth: "sign_in" })],
      signingIn: { mail: { attempt: 1, url: "https://example.com/sign-in" } },
    });
    expect(html).toContain('href="https://example.com/sign-in"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Start over");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("Disconnect");
  });

  it("asks for each value a server needs, and requires only the missing ones", () => {
    const values = [
      { name: "WIKI_KEY", is_set: true },
      { name: "WIKI_SITE", is_set: false },
    ];
    const html = render({
      connectors: [connector(failed("unauthorized"), { auth: "env", values })],
    });
    expect(html).toContain("WIKI_KEY (stored)</span>");
    expect(html).toContain("WIKI_SITE</span>");
    expect(html.match(/<input/g)).toHaveLength(2);
    expect(html.match(/<input[^>]*required=""/g)).toHaveLength(1);
  });

  it("shows a message as plain text", () => {
    const html = render({
      connectors: [connector(failed("unauthorized", "<b>Expired</b>"), { auth: "sign_in" })],
    });
    expect(html).toContain("&lt;b&gt;Expired&lt;/b&gt;");
    expect(html).not.toMatch(/\sstyle="/);
    const other = render({ connectors: [connector(failed("error", "It broke"))] });
    expect(other).toContain("It broke");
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
    expect(text(400, "bad_request")).toContain("without spaces");
    expect(connectorErrorText(new DaemonError(409, "secrets_unavailable", "No key."))).toBe(
      "No key.",
    );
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

it("sends a token once, and removes it", async () => {
  const seen: unknown[] = [];
  const client = new DaemonClient({
    baseUrl: "",
    token: "t",
    fetch: (async (url: string, init: RequestInit) => {
      seen.push([init.method, url, init.body]);
      return Response.json({ connector: connector() });
    }) as typeof fetch,
  });
  const checked = await client.setConnectorToken("w", "a/b", "abc");
  expect(checked).toMatchObject({ id: "mail", health: { status: "ok" } });
  await client.setConnectorToken("w", "a/b", null);
  const path = "/api/workspaces/w/connectors/a%2Fb/token";
  expect(seen).toEqual([
    ["PUT", path, JSON.stringify({ token: "abc" })],
    ["DELETE", path, undefined],
  ]);
});

it("signs in, out, and stores values for a server", async () => {
  const seen: unknown[] = [];
  let url = "https://example.com/sign-in";
  const client = new DaemonClient({
    baseUrl: "",
    token: "t",
    fetch: (async (href: string, init: RequestInit) => {
      seen.push([init.method, href.replace("/api/workspaces/w/connectors/mail", ""), init.body]);
      return Response.json({
        attempt: 1,
        url,
        detail: "Signed out.",
        sign_in: { attempt: 1, state: "waiting", detail: null },
        connector: connector(),
      });
    }) as typeof fetch,
  });
  await client.setClientSecret("w", "mail", "abc");
  expect(await client.startSignIn("w", "mail")).toEqual({ attempt: 1, url });
  expect((await client.signInStatus("w", "mail")).sign_in.state).toBe("waiting");
  expect(await client.signOutConnector("w", "mail")).toBe("Signed out.");
  await client.setServerValues("w", "mail", { KEY: "a b" });
  await client.setServerValues("w", "mail", null);
  expect(seen).toEqual([
    ["PUT", "/client-secret", JSON.stringify({ client_secret: "abc" })],
    ["POST", "/sign-in", "{}"],
    ["GET", "/sign-in", undefined],
    ["DELETE", "/sign-in", undefined],
    ["PUT", "/env", JSON.stringify({ env: { KEY: "a b" } })],
    ["DELETE", "/env", undefined],
  ]);
  // Only a web page is ever opened: a script address would run as DeskOS.
  url = "javascript:alert(1)";
  await expect(client.startSignIn("w", "mail")).rejects.toMatchObject({ code: "malformed" });
});
