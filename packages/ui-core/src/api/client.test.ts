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

  it("covers the queue and review routes", async () => {
    const jobRecord = {
      id: "j/1",
      title: "T",
      instructions: "I",
      state: "review",
      source: "user",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const { fetchImpl, seen } = fakeFetch((url, init) => {
      if (url.endsWith("/vocabulary"))
        return { status: 200, body: { vocabulary: { job: { singular: "Run", plural: "Runs" } } } };
      if (url.endsWith("/sandbox-providers"))
        return { status: 200, body: { providers: [{ id: "core.scratch", label: "Scratch" }] } };
      if (url.endsWith("/jobs") && init.method === "GET")
        return { status: 200, body: { jobs: [jobRecord] } };
      if (url.includes("/log"))
        return { status: 200, body: { entries: [{ kind: "text", at: "x" }], total: 1 } };
      if (url.endsWith("/diff")) return { status: 200, body: { diff: null } };
      if (url.endsWith("/delivery-modes"))
        return { status: 200, body: { modes: [{ id: "publish", label: "Publish to the shelf" }] } };
      if (url.endsWith("/approve"))
        return { status: 202, body: { job: jobRecord, pending_id: "p1" } };
      if (url.endsWith("/job-defaults"))
        return { status: 200, body: { test_command: ["pnpm", "test"] } };
      return { status: 200, body: { job: jobRecord } };
    });
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    expect((await client.vocabulary("w")).job?.singular).toBe("Run");
    expect(await client.sandboxProviders("w")).toEqual([{ id: "core.scratch", label: "Scratch" }]);
    const [listed] = await client.jobs("w");
    expect(listed).toMatchObject({ budget: {}, cost_total_usd: 0, tokens_total: 0 });
    await client.job("w", "j/1");
    await client.createJob("w", { title: "T", instructions: "I", provider: "core.scratch" });
    expect((await client.jobLog("w", "j/1", 50)).total).toBe(1);
    expect(await client.jobDiff("w", "j/1")).toBeNull();
    await client.jobAction("w", "j/1", "reject");
    await client.requestChanges("w", "j/1", "More");
    expect(await client.jobDefaults("w")).toEqual({ test_command: ["pnpm", "test"] });
    expect(await client.jobDeliveryModes("w", "j/1")).toEqual([
      { id: "publish", label: "Publish to the shelf" },
    ]);
    expect((await client.approveJob("w", "j/1", "publish")).pending_id).toBe("p1");
    await client.approveJob("w", "j/1");
    expect(seen.map((x) => `${x.init.method} ${x.url}`)).toEqual([
      "GET /api/workspaces/w/vocabulary",
      "GET /api/workspaces/w/sandbox-providers",
      "GET /api/workspaces/w/jobs",
      "GET /api/workspaces/w/jobs/j%2F1",
      "POST /api/workspaces/w/jobs",
      "GET /api/workspaces/w/jobs/j%2F1/log?limit=50",
      "GET /api/workspaces/w/jobs/j%2F1/diff",
      "POST /api/workspaces/w/jobs/j%2F1/reject",
      "POST /api/workspaces/w/jobs/j%2F1/request-changes",
      "GET /api/workspaces/w/job-defaults",
      "GET /api/workspaces/w/jobs/j%2F1/delivery-modes",
      "POST /api/workspaces/w/jobs/j%2F1/approve",
      "POST /api/workspaces/w/jobs/j%2F1/approve",
    ]);
    expect(seen[11]?.init.body).toBe(JSON.stringify({ mode: "publish" }));
    expect(seen[12]?.init.body).toBe("{}");
    expect(seen[4]?.init.body).toBe(
      JSON.stringify({ title: "T", instructions: "I", provider: "core.scratch" }),
    );
    expect(seen[7]?.init.body).toBe("{}");
    expect(seen[8]?.init.body).toBe(JSON.stringify({ feedback: "More" }));
  });

  it("refuses a job record that does not match the expected shape", async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 200, body: { job: { id: 1 } } }));
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    await expect(client.job("w", "j")).rejects.toMatchObject({ code: "malformed" });
  });

  it("reports a running job's diff refusal by its code", async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 409, body: { error: "job_running" } }));
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    await expect(client.jobDiff("w", "j")).rejects.toMatchObject({
      status: 409,
      code: "job_running",
    });
  });
});
