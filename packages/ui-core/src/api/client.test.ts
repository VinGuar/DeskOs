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
    await client.audit("w", { limit: 5, syncs: false });
    expect(seen.map((s) => s.url)).toEqual([
      "/api/workspaces/w/audit",
      "/api/workspaces/w/audit?action=approval.*&limit=5",
      "/api/workspaces/w/audit?limit=5&syncs=0",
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
    expect(await client.approvals("w")).toEqual({ pending: [], unsent: [] });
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

  it("asks, continues, cancels, and deletes conversations on the right paths", async () => {
    const at = "2026-01-01T00:00:00Z";
    const question = { id: "m1", role: "user", content: "hi", at };
    const { fetchImpl, seen } = fakeFetch((url, init) => {
      if (init.method === "DELETE") return { status: 200, body: { deleted: true } };
      if (url.endsWith("/cancel")) return { status: 200, body: { cancelled: true } };
      return { status: 202, body: { conversation_id: "c/1", question, answer_id: "m2" } };
    });
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    const started = await client.ask("w", "hi");
    expect(started.question.status).toBe("complete");
    await client.ask("w", "more", "c/1");
    expect(await client.cancelChat("w", "c/1")).toBe(true);
    await client.deleteChat("w", "c/1");
    expect(seen.map((s) => `${s.init.method} ${s.url}`)).toEqual([
      "POST /api/workspaces/w/chats",
      "POST /api/workspaces/w/chats/c%2F1/messages",
      "POST /api/workspaces/w/chats/c%2F1/cancel",
      "DELETE /api/workspaces/w/chats/c%2F1",
    ]);
    expect(seen[1]?.init.body).toBe(JSON.stringify({ question: "more" }));
    expect(seen[3]?.init.body).toBeUndefined();
  });

  it("sends proposal edits only when there are some, and reads a job prefill", async () => {
    const proposal = { id: "P1", kind: "job", title: "T", body: "B", status: "open" };
    const { fetchImpl, seen } = fakeFetch((url) =>
      url.endsWith("/dismiss")
        ? { status: 200, body: { proposal: { ...proposal, status: "dismissed" } } }
        : { status: 200, body: { proposal, prefill: { title: "T", instructions: "B" } } },
    );
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    const out = await client.acceptProposal("w", "c", "m", "P1");
    expect(out.prefill).toEqual({ title: "T", instructions: "B" });
    await client.acceptProposal("w", "c", "m", "P1", {});
    await client.acceptProposal("w", "c", "m", "P1", { title: "New", due: null });
    expect((await client.dismissProposal("w", "c", "m", "P1")).status).toBe("dismissed");
    expect(seen.map((s) => s.url)).toEqual([
      "/api/workspaces/w/chats/c/messages/m/proposals/P1/accept",
      "/api/workspaces/w/chats/c/messages/m/proposals/P1/accept",
      "/api/workspaces/w/chats/c/messages/m/proposals/P1/accept",
      "/api/workspaces/w/chats/c/messages/m/proposals/P1/dismiss",
    ]);
    expect(seen.map((s) => s.init.body)).toEqual([
      "{}",
      "{}",
      JSON.stringify({ edits: { title: "New", due: null } }),
      "{}",
    ]);
  });

  it("asks for a job only when the box is checked, starts a job card, and talks to a job", async () => {
    const at = "2026-01-01T00:00:00Z";
    const question = { id: "m1", role: "user", content: "hi", at, as_job: true };
    const jobRecord = {
      id: "j1",
      title: "T",
      instructions: "I",
      state: "running",
      source: "chat",
      created_at: at,
      updated_at: at,
    };
    const { fetchImpl, seen } = fakeFetch((url) => {
      if (url.endsWith("/say")) return { status: 200, body: { result: "queued", job: jobRecord } };
      if (url.endsWith("/accept"))
        return {
          status: 200,
          body: {
            proposal: {
              id: "P1",
              kind: "job",
              title: "T",
              body: "I",
              status: "accepted",
              result: { ref: "j1", view: "job" },
            },
          },
        };
      return { status: 202, body: { conversation_id: "c", question, answer_id: "m2" } };
    });
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    expect((await client.ask("w", "hi", undefined, { asJob: true })).question.as_job).toBe(true);
    await client.ask("w", "hi", "c", {});
    const started = await client.acceptProposal("w", "c", "m", "P1", undefined, { start: true });
    expect(started.proposal.result).toEqual({ ref: "j1", view: "job" });
    expect((await client.sayToJob("w", "j/1", "Also the beans")).result).toBe("queued");
    expect(seen.map((s) => `${s.init.method} ${s.url}`)).toEqual([
      "POST /api/workspaces/w/chats",
      "POST /api/workspaces/w/chats/c/messages",
      "POST /api/workspaces/w/chats/c/messages/m/proposals/P1/accept",
      "POST /api/workspaces/w/jobs/j%2F1/say",
    ]);
    expect(seen.map((s) => s.init.body)).toEqual([
      JSON.stringify({ question: "hi", as_job: true }),
      JSON.stringify({ question: "hi" }),
      JSON.stringify({ start: true }),
      JSON.stringify({ text: "Also the beans" }),
    ]);
  });

  it("reads work items and a brief, with the id in the query", async () => {
    const item = { id: "w/1 ?", title: "Pond", status: "open", path: "Pond.md" };
    const brief = {
      work_item: item,
      captured_at: null,
      last: null,
      state: [],
      blocking: [],
      next: null,
      summary: null,
    };
    const summary_run = { running: false, problem: { reason: "outdated" } };
    const { fetchImpl, seen } = fakeFetch((url) => ({
      status: 200,
      body: url.includes("/brief") ? { brief, summary_run } : { work_items: [item], total: 7 },
    }));
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    expect(await client.workItems("w")).toEqual({ items: [item], total: 7 });
    expect(await client.workItemBrief("w", "w/1 ?")).toEqual({ brief, summaryRun: summary_run });
    expect(seen.map((s) => s.url)).toEqual([
      "/api/workspaces/w/work-items",
      "/api/workspaces/w/work-items/brief?id=w%2F1+%3F",
    ]);
  });

  it("reads what waits on the owner, and refuses an item without reasons", async () => {
    const item = {
      id: "talk/m1",
      thread: "talk/t1",
      title: "Pond",
      priority: "needs_reply",
      reasons: [{ code: "question", points: 20 }],
      evidence: [{ id: "talk/m1", provider: "paste", title: "Pond" }],
      can_reply: false,
    };
    let items: object[] = [item];
    const { fetchImpl, seen } = fakeFetch(() => ({ status: 200, body: { items, total: 7 } }));
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    expect(await client.triage("w/1")).toEqual({ items: [item], total: 7 });
    expect(seen[0]?.url).toBe("/api/workspaces/w%2F1/triage");
    items = [{ ...item, reasons: undefined }];
    await expect(client.triage("w")).rejects.toMatchObject({ code: "malformed" });
  });

  it("puts what waits at a priority, and takes that back, with the ids in the body", async () => {
    const { fetchImpl, seen } = fakeFetch(() => ({
      status: 200,
      body: { thread: "a/t", item: "a/1", priority: null },
    }));
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    await client.setTriagePriority("w", { thread: "a/t", id: "a/1" }, "noise");
    await client.setTriagePriority("w", { thread: "a/t", id: "a/1" }, null);
    expect(seen.map((s) => `${s.init.method} ${s.url}`)).toEqual(
      Array(2).fill("PUT /api/workspaces/w/triage/priority"),
    );
    expect(seen.map((s) => JSON.parse(String(s.init.body)))).toEqual([
      { thread: "a/t", item: "a/1", priority: "noise" },
      { thread: "a/t", item: "a/1", priority: null },
    ]);
  });

  it("asks for a suggestion and stops it, with the ids in the body", async () => {
    const { fetchImpl, seen } = fakeFetch((url) =>
      url.endsWith("/cancel")
        ? { status: 200, body: { cancelled: false } }
        : { status: 202, body: { started: true } },
    );
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    await client.startTriageSuggestion("w", { thread: "a/t", id: "a/1" });
    await client.stopTriageSuggestion("w", { thread: "a/t", id: "a/1" });
    expect(seen.map((s) => `${s.init.method} ${s.url}`)).toEqual([
      "POST /api/workspaces/w/triage/suggestion",
      "POST /api/workspaces/w/triage/suggestion/cancel",
    ]);
    expect(seen.map((s) => JSON.parse(String(s.init.body)))).toEqual(
      Array(2).fill({ thread: "a/t", item: "a/1" }),
    );
  });

  it("puts a reply in Approvals with the ids in the body, and gives the request", async () => {
    let answer: { status: number; body: unknown } = { status: 201, body: { request: "r1" } };
    const { fetchImpl, seen } = fakeFetch(() => answer);
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    const item = { thread: "a/t", id: "a/1" };
    expect(await client.replyToTriage("w", item, "Yes.")).toBe("r1");
    expect(seen[0]?.init.method).toBe("POST");
    expect(seen[0]?.url).toBe("/api/workspaces/w/triage/reply");
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual({
      thread: "a/t",
      item: "a/1",
      text: "Yes.",
    });
    answer = { status: 409, body: { error: "reply_not_possible", detail: "locked" } };
    await expect(client.replyToTriage("w", item, "Yes.")).rejects.toMatchObject({
      code: "reply_not_possible",
      detail: "locked",
    });
  });

  it("asks for a summary and stops it, with the id in the body", async () => {
    const { fetchImpl, seen } = fakeFetch((url) =>
      url.endsWith("/cancel")
        ? { status: 200, body: { cancelled: false } }
        : { status: 202, body: { started: true } },
    );
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    await client.startSummary("w", "w/1 ?");
    await client.stopSummary("w", "w/1 ?");
    expect(seen.map((s) => `${s.init.method} ${s.url}`)).toEqual([
      "POST /api/workspaces/w/work-items/summary",
      "POST /api/workspaces/w/work-items/summary/cancel",
    ]);
    expect(seen.map((s) => s.init.body)).toEqual(Array(2).fill(JSON.stringify({ id: "w/1 ?" })));
  });

  it("puts source and note ids in the query, where paths are safe", async () => {
    const { fetchImpl, seen } = fakeFetch((url) =>
      url.includes("/chat/source")
        ? {
            status: 200,
            body: { target: { kind: "note", id: "a b.md", title: "A", view: "note" } },
          }
        : {
            status: 200,
            body: {
              note: { path: "a b.md", title: "A", fields: {}, body: "x", truncated: false },
            },
          },
    );
    const client = new DaemonClient({ baseUrl: "", token, fetch: fetchImpl });
    expect((await client.chatSource("w", "note", "dir/a b.md")).view).toBe("note");
    expect((await client.note("w", { path: "dir/a b.md" })).body).toBe("x");
    await client.note("w", { id: "wi_1" });
    expect(seen.map((s) => s.url)).toEqual([
      "/api/workspaces/w/chat/source?kind=note&id=dir%2Fa+b.md",
      "/api/workspaces/w/notes/one?path=dir%2Fa+b.md",
      "/api/workspaces/w/notes/one?id=wi_1",
    ]);
  });
});
