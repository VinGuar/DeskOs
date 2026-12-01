import { describe, expect, it } from "vitest";
import { DaemonClient, DaemonError } from "./client.ts";

interface Seen {
  url: string;
  init: RequestInit;
}

function fakeFetch(reply: (url: string, init: RequestInit) => { status: number; body: unknown }) {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init: init ?? {} });
    const r = reply(url, init ?? {});
    return new Response(r.body === undefined ? "not json" : JSON.stringify(r.body), {
      status: r.status,
    });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

const token = ["tok", "en_", "abcdefghijklmnopqrstu"].join("");

describe("DaemonClient", () => {
  it("sends the bearer token, never cookies, and parses responses", async () => {
    const { fetchImpl, seen } = fakeFetch(() => ({
      status: 200,
      body: { workspaces: [{ id: "a", name: "A", type: "personal", extra: 1 }] },
    }));
    const client = new DaemonClient({ baseUrl: "http://127.0.0.1:1/", token, fetch: fetchImpl });
    expect(await client.workspaces()).toEqual([{ id: "a", name: "A", type: "personal", extra: 1 }]);
    expect(seen[0]?.url).toBe("http://127.0.0.1:1/api/workspaces");
    expect(seen[0]?.init.headers).toEqual({ authorization: `Bearer ${token}` });
    expect(seen[0]?.init.credentials).toBe("omit");
  });

  it("encodes ids and posts JSON bodies", async () => {
    const { fetchImpl, seen } = fakeFetch((url) =>
      url.endsWith("/approve")
        ? { status: 200, body: { approval: { id: "x" } } }
        : { status: 200, body: { rejection: { reason: "rejected" } } },
    );
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    await client.approve("w 1", "p/2", "fine");
    await client.reject("w", "p");
    expect(seen[0]?.url).toBe("/api/workspaces/w%201/approvals/p%2F2/approve");
    expect(seen[0]?.init.method).toBe("POST");
    expect(seen[0]?.init.body).toBe(JSON.stringify({ note: "fine" }));
    expect(seen[0]?.init.headers).toMatchObject({ "content-type": "application/json" });
    expect(seen[1]?.init.body).toBe("{}");
  });

  it("builds audit queries only from given filters", async () => {
    const { fetchImpl, seen } = fakeFetch(() => ({
      status: 200,
      body: { entries: [], total: 0, skipped: 0 },
    }));
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    await client.audit("w");
    await client.audit("w", { action: "approval.*", limit: 5 });
    expect(seen.map((s) => s.url)).toEqual([
      "/api/workspaces/w/audit",
      "/api/workspaces/w/audit?action=approval.*&limit=5",
    ]);
  });

  it("turns daemon errors, bad JSON, bad shapes, and network failures into DaemonError", async () => {
    const cases: [() => { status: number; body: unknown }, number, string][] = [
      [() => ({ status: 401, body: { error: "unauthorized" } }), 401, "unauthorized"],
      [() => ({ status: 500, body: undefined }), 500, "error"],
      [() => ({ status: 200, body: { workspaces: "nope" } }), 200, "malformed"],
    ];
    for (const [reply, status, code] of cases) {
      const { fetchImpl } = fakeFetch(reply);
      const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
      const err = await client.workspaces().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DaemonError);
      expect(err).toMatchObject({ status, code });
    }
    const down = new DaemonClient({
      baseUrl: "",
      token,
      fetch: (async () => {
        throw new TypeError("connection refused");
      }) as typeof fetch,
    });
    await expect(down.health()).rejects.toMatchObject({ status: 0, code: "network" });
  });

  it("covers the remaining endpoints", async () => {
    const bodies: Record<string, unknown> = {
      "/api/health": { ok: true, version: "0", paused: false },
      "/api/automation": { paused: true },
      "/api/automation/pause": { paused: true },
      "/api/automation/resume": { paused: false },
      "/api/workspaces/w/approvals": { pending: [] },
      "/api/workspaces/w/packs": { packs: [] },
      "/api/workspaces/w/panels": {
        panels: [
          {
            id: "p.a",
            pack_id: "p",
            feature_id: "f",
            value: { title: "A", component: "core.text" },
          },
        ],
      },
    };
    const { fetchImpl } = fakeFetch((url) => ({ status: 200, body: bodies[url] }));
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    expect(await client.health()).toEqual({ ok: true, version: "0", paused: false });
    expect(await client.automation()).toBe(true);
    expect(await client.setPaused(true)).toBe(true);
    expect(await client.setPaused(false)).toBe(false);
    expect(await client.approvals("w")).toEqual([]);
    expect(await client.packs("w")).toEqual([]);
    expect((await client.panels("w"))[0]?.value.size).toBe("medium");
  });
});
