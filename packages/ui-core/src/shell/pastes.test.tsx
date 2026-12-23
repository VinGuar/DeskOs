import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type ConnectorView,
  DaemonClient,
  DaemonError,
  type PasteInputView,
  type PasteView,
} from "../api/client.ts";
import { PanelRegistry } from "../panels/registry.ts";
import { App } from "./App.tsx";
import {
  EMPTY_DRAFT,
  type PasteDraft,
  type PastesState,
  PastesView,
  pasteErrorText,
  pasteInput,
} from "./pastes.tsx";

const place = (id: string, kind: string, enabled = true): ConnectorView => ({
  id,
  kind,
  provider: "paste",
  label: `Pasted ${kind}`,
  auth: "none",
  has_secret: false,
  has_client_secret: null,
  values: null,
  effective: ["read"],
  health: { status: "unknown" },
  config: { enabled },
  sync: {
    every_minutes: 60,
    next_at: null,
    running: false,
    last_ok_at: null,
    more: false,
    error: null,
    items: 0,
  },
});

const paste: PasteView = {
  id: "p1",
  pasted_at: "2026-01-02T10:00:00.000Z",
  from: "Sam",
  channel: "garden",
  snippet: "**Water** the <b>beds</b>",
};

const state = (p: Partial<PastesState>): PastesState => ({
  places: [place("team", "chat")],
  problems: [],
  placeId: "team",
  pastes: [],
  draft: EMPTY_DRAFT,
  busy: null,
  error: null,
  notice: null,
  ...p,
});

const noop = () => {};
const render = (p: Partial<PastesState>): string =>
  renderToString(
    <PastesView state={state(p)} onPick={noop} onChange={noop} onSave={noop} onDelete={noop} />,
  );

const draft = (p: Partial<PasteDraft>): PasteDraft => ({ ...EMPTY_DRAFT, ...p });

describe("pasteInput", () => {
  it("sends the text as it is and leaves empty fields out", () => {
    expect(pasteInput("chat", draft({ text: " hi\n", from: "  " }))).toEqual({
      ok: true,
      input: { text: " hi\n" },
    });
  });

  it("sends only the fields the kind has", () => {
    const all = draft({ text: "hi", from: " Sam ", subject: " Beds ", channel: " garden " });
    expect(pasteInput("chat", all)).toEqual({
      ok: true,
      input: { text: "hi", from: "Sam", channel: "garden" },
    });
    expect(pasteInput("email", all)).toEqual({
      ok: true,
      input: { text: "hi", from: "Sam", subject: "Beds" },
    });
  });

  it("reads the date as local time", () => {
    expect(pasteInput("chat", draft({ text: "hi", at: "2026-03-04T05:06" }))).toEqual({
      ok: true,
      input: { text: "hi", at: new Date(2026, 2, 4, 5, 6).toISOString() },
    });
    for (const at of ["soon", "+012026-03-04T05:06"]) {
      expect(pasteInput("chat", draft({ text: "hi", at }))).toEqual({
        ok: false,
        message: "That date is not valid.",
      });
    }
  });

  it("refuses no text, and more than the daemon takes, counted in bytes as sent", () => {
    expect(pasteInput("chat", draft({ text: " \n" })).ok).toBe(false);
    // {"text":""} is 11 bytes.
    const most = 64 * 1024 - 11;
    expect(pasteInput("chat", draft({ text: "a".repeat(most) })).ok).toBe(true);
    const refused = pasteInput("chat", draft({ text: "a".repeat(most + 1) }));
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("64 KB") });
    expect(pasteInput("chat", draft({ text: "é".repeat(most / 2 + 1) })).ok).toBe(false);
  });
});

describe("pasteErrorText", () => {
  it("explains each refusal", () => {
    const text = (status: number, code: string, detail?: string) =>
      pasteErrorText(new DaemonError(status, code, detail));
    expect(text(400, "bad_paste", "a chat message has no subject")).toBe(
      "Not saved: a chat message has no subject.",
    );
    expect(text(409, "disabled")).toContain("turned off");
    expect(text(413, "body_too_large")).toContain(".eml");
    expect(text(0, "network")).toContain("did not answer");
    expect(text(404, "unknown_paste")).toContain("already deleted");
    expect(text(500, "internal")).toBe("Request failed (internal).");
    expect(pasteErrorText(new Error("x"))).toBe("Request failed.");
  });
});

describe("PastesView", () => {
  it("shows pastes as plain text", () => {
    const html = render({ pastes: [paste] });
    expect(html).toContain("**Water** the &lt;b&gt;beds&lt;/b&gt;");
    expect(html).toContain("Sam in garden");
    expect(html).toContain('aria-label="Delete paste: Sam in garden"');
    expect(html).toContain("1 paste<");
    expect(html).not.toMatch(/\sstyle="/);
  });

  it("asks for what the kind has, and for a place only when there are several", () => {
    const chat = render({});
    expect(chat).toContain("Channel or group");
    expect(chat).not.toContain(">Subject<");
    expect(chat).not.toContain("Paste into");
    const email = render({ places: [place("team", "chat"), place("m", "email")], placeId: "m" });
    expect(email).toContain(">Subject<");
    expect(email).not.toContain("Channel or group");
    expect(email).toContain("Paste into");
    expect(email).toContain("Email (m)");
  });

  it("says how to add a place when there is none", () => {
    const html = render({ places: [], placeId: null, pastes: null });
    expect(html).toContain("No place for pastes yet");
    expect(html).toContain("&quot;provider&quot;: &quot;paste&quot;");
    expect(html).not.toContain("<form");
  });

  it("does not say there is no place when the places could not be loaded", () => {
    const html = render({ places: [], placeId: null, pastes: null, error: "Request failed." });
    expect(html).toContain("Request failed.");
    expect(html).not.toContain("No place for pastes yet");
  });

  it("a place that is turned off takes nothing, but its pastes can go", () => {
    const html = render({ places: [place("team", "chat", false)], pastes: [paste] });
    expect(html).toContain("is turned off in config.json");
    expect(html).not.toContain("<textarea");
    expect(html).toContain("Delete paste");
  });

  it("names config entries that cannot be used", () => {
    const html = render({
      problems: [{ id: "bad", kind: "calendar", provider: "paste", problem: "wrong kind" }],
    });
    expect(html).toContain("&quot;bad&quot; in config.json cannot be used: wrong kind");
  });

  it("keeps the draft on screen with the reason it was refused", () => {
    const html = render({
      draft: draft({ text: "half done" }),
      notice: { tone: "danger", text: "Not saved: no." },
    });
    expect(html).toContain("half done");
    expect(html).toMatch(/role="alert"[\s\S]*Not saved: no\./);
  });
});

describe("Pastes in the shell", () => {
  const app = (pastes: Partial<PastesState>, view: "home" | "pastes" = "home"): string =>
    renderToString(
      <App
        client={new DaemonClient({ baseUrl: "", token: "t" })}
        stream={null}
        registry={new PanelRegistry()}
        initial={{
          workspaces: [{ id: "a", name: "A", type: "personal" }],
          current: "a",
          view,
          paletteOpen: true,
          pastes,
        }}
      />,
    );

  it("is in the sidebar only where it is set up, and always in the palette", () => {
    const without = app({ places: [] });
    expect(without).not.toContain("<span>Pastes</span>");
    expect(without).toContain("Paste email or chat");
    expect(app(state({}))).toContain("<span>Pastes</span>");
    expect(app({ places: [] }, "pastes")).toContain("<span>Pastes</span>");
  });
});

describe("DaemonClient pastes", () => {
  it("calls the paste routes with encoded ids", async () => {
    const seen: string[] = [];
    const bodies: unknown[] = [];
    const client = new DaemonClient({
      baseUrl: "",
      token: "t",
      fetch: (async (url: string, init: RequestInit) => {
        seen.push(`${init.method} ${url}`);
        if (init.body) bodies.push(JSON.parse(String(init.body)));
        const body =
          init.method === "POST"
            ? { paste, is_new: true }
            : init.method === "DELETE"
              ? { removed: true }
              : url.endsWith("/pastes")
                ? { pastes: [paste] }
                : { connectors: [{ ...place("team", "chat"), auth: "none" }], problems: [] };
        return new Response(JSON.stringify(body));
      }) as typeof fetch,
    });
    const input: PasteInputView = { text: "hi", channel: "garden" };
    expect((await client.connectors("w")).connectors[0]?.id).toBe("team");
    expect(await client.pastes("w", "a/b")).toEqual([paste]);
    expect(await client.addPaste("w", "team", input)).toEqual({ paste, is_new: true });
    await client.deletePaste("w", "team", "p/1");
    expect(seen).toEqual([
      "GET /api/workspaces/w/connectors",
      "GET /api/workspaces/w/connectors/a%2Fb/pastes",
      "POST /api/workspaces/w/connectors/team/pastes",
      "DELETE /api/workspaces/w/connectors/team/pastes/p%2F1",
    ]);
    expect(bodies).toEqual([input]);
  });
});
