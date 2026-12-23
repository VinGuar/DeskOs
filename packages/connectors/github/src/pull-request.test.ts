import {
  type ActRequest,
  ApprovalGate,
  AuditLog,
  type ConnectorConfigInput,
  ConnectorHost,
} from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { GitHubClient } from "./client.ts";
import { GitHubConnector } from "./connector.ts";
import { MAX_TITLE_CHARS, type NewPull } from "./pull-request.ts";
import { MAX_TEXT_CHARS } from "./request.ts";

const API = "https://api.example.test";
const HEAD = "ab".repeat(20);
const signal = new AbortController().signal;
const pull: NewPull = {
  title: "Add a gate",
  text: "Closes nothing.\n\n- one",
  head: "deskos/job-1",
  commit: HEAD,
  base: "main",
};
const request = (change: Partial<NewPull> = {}, target = "octo/app"): ActRequest => ({
  type: "pull_request.open",
  target,
  params: { ...pull, ...change },
});
const at = (sha: string) => () => Response.json({ ref: "x", object: { type: "commit", sha } });
const opened = () =>
  Response.json({ number: 31, html_url: "https://x.test/pull/31" }, { status: 201 });

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

type Answer = () => Response | Promise<Response>;

function setup(opts: { branch?: Answer; answer?: Answer } = {}) {
  const sent: { method: string; url: string; body?: unknown }[] = [];
  const clock = new FakeClock();
  const client = new GitHubClient({
    token: async () => "t",
    clock,
    baseUrl: API,
    writes: true,
    fetch: async (url, init) => {
      const method = String(init.method);
      const body = init.body === undefined ? {} : { body: JSON.parse(String(init.body)) };
      sent.push({ method, url, ...body });
      return method === "GET" ? (opts.branch ?? at(HEAD))() : (opts.answer ?? opened)();
    },
  });
  const connector = new GitHubConnector({ id: "gh", repositories: ["Octo/App"], client, clock });
  const act = (req = request()) => connector.act(req, {} as never, signal);
  return { sent, clock, connector, act };
}

describe("drafting a pull request", () => {
  it("shows everything that would be sent and sends nothing", async () => {
    const { connector, sent } = setup();
    expect(await connector.draft(request())).toEqual({
      type: "pull_request.open",
      target: "Octo/App",
      preview: [
        "Open a pull request in Octo/App: deskos/job-1 into main",
        `Commit: ${HEAD}`,
        "Title: Add a gate",
        "",
        "Closes nothing.\n\n- one",
      ].join("\n"),
      params: pull,
    });
    expect((await connector.draft(request({ text: "" }))).preview).toMatch(/\(no description\)$/);
    expect(sent).toEqual([]);
  });

  const extra = { ...request(), params: { ...pull, draft: true } };
  it.each<[string, ActRequest, RegExp]>([
    ["another repository", request({}, "octo/other"), /not one of this connector's/],
    ["a number in the target", request({}, "octo/app#1"), /not one of this connector's/],
    ["something extra", extra, /and nothing else/],
    ["a missing commit", { ...request(), params: { title: "a" } }, /takes title, text/],
    ["a blank title", request({ title: " " }), /title is empty/],
    ["two lines of title", request({ title: "a\nb" }), /single line/],
    ["a title too long", request({ title: "a".repeat(MAX_TITLE_CHARS + 1) }), /title is longer/],
    ["a hidden title", request({ title: "a\u202eb" }), /title has hidden characters/],
    ["a text too long", request({ text: "a".repeat(MAX_TEXT_CHARS + 1) }), /description is longer/],
    ["a hidden text", request({ text: "a\u{e0041}" }), /description has hidden characters/],
    ["a branch in a fork", request({ head: "sam:work" }), /branch with that name/],
    ["a path as branch", request({ head: "a/../../b" }), /branch with that name/],
    ["a target branch with a query", request({ base: "main?x=1" }), /branch with that name/],
    ["one branch twice", request({ head: "main" }), /two different branches/],
    ["a short commit id", request({ commit: "abababa" }), /full id/],
  ])("refuses %s, for a draft and for an act", async (_name, req, message) => {
    const { connector, act, sent } = setup();
    await expect(connector.draft(req)).rejects.toThrow(message);
    await expect(act(req)).rejects.toThrow(message);
    expect(sent).toEqual([]);
  });
});

describe("opening a pull request", () => {
  async function hosted(config: ConnectorConfigInput) {
    const s = setup();
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const base = { workspaceId: "w", clock: s.clock, internalDir: t.dir };
    const audit = new AuditLog(base);
    const approvals = new ApprovalGate({ ...base, audit });
    cleanups.push(() => approvals.close());
    await approvals.start();
    const inbox = approvals.claimInbox();
    const host = new ConnectorHost({ ...base, audit, approvals });
    await host.add(s.connector, config);
    const draft = await host.draft("gh", { ...request(), params: { ...pull } });
    const pending = await approvals.submit({
      title: "Pull request",
      summary: draft.preview,
      action: host.actionSpec("gh", draft),
      requested_by: { type: "user", id: "owner" },
      source: "test",
    });
    const approval = await inbox.approve(pending.id, { by: { type: "user", id: "owner" } });
    return { ...s, host, approval };
  }

  it("checks the branch, then sends exactly what was approved, once", async () => {
    const { host, approval, sent } = await hosted({
      capabilities: ["read", "draft", "act"],
      act_types: ["pull_request.open"],
    });
    expect(sent).toEqual([]);
    expect(await host.act(approval)).toEqual({
      ref: "Octo/App#31",
      data: { url: "https://x.test/pull/31" },
    });
    await expect(host.act(approval)).rejects.toThrow();
    expect(sent).toEqual([
      { method: "GET", url: `${API}/repos/Octo/App/git/ref/heads/deskos/job-1` },
      {
        method: "POST",
        url: `${API}/repos/Octo/App/pulls`,
        body: { title: pull.title, body: pull.text, head: pull.head, base: pull.base },
      },
    ]);
  });

  it("stays off when only comments are turned on", async () => {
    const { host, approval, sent } = await hosted({
      capabilities: ["read", "draft", "act"],
      act_types: ["comment"],
    });
    await expect(host.act(approval)).rejects.toMatchObject({ reason: "not_enabled" });
    expect(sent).toEqual([]);
  });

  it.each<[string, Answer, RegExp]>([
    ["is at another commit", at("cd".repeat(20)), /nothing was sent: .* approved commit/],
    ["is not there", () => new Response("{}", { status: 404 }), /nothing was sent: .* is not in/],
    ["cannot be checked", () => new Response("{}", { status: 502 }), /answered 502/],
  ])("opens nothing when the branch %s", async (_name, branch, message) => {
    const { act, sent } = setup({ branch });
    await expect(act()).rejects.toMatchObject({
      message: expect.stringMatching(message),
      uncertain: false,
    });
    expect(sent.map((s) => s.method)).toEqual(["GET"]);
  });

  it("says when it may have been opened anyway, and never tries twice", async () => {
    const { act, sent } = setup({ answer: () => new Response("{}", { status: 502 }) });
    await expect(act()).rejects.toMatchObject({ uncertain: true });
    expect(sent.map((s) => s.method)).toEqual(["GET", "POST"]);
  });

  it("counts as done when only the answer is unreadable", async () => {
    expect(await setup({ answer: () => new Response("<", { status: 201 }) }).act()).toEqual({});
  });

  it("gives the likely reasons when GitHub does not accept it", async () => {
    const { act } = setup({ answer: () => new Response("{}", { status: 422 }) });
    await expect(act()).rejects.toMatchObject({
      message: expect.stringMatching(/may already have an open pull request/),
      uncertain: false,
    });
  });
});
