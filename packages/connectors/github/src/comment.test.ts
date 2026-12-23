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
import { MAX_COMMENT_CHARS } from "./comment.ts";
import { GitHubConnector } from "./connector.ts";

const API = "https://api.example.test";
const signal = new AbortController().signal;
const comment = (change: Partial<ActRequest> = {}): ActRequest => ({
  type: "comment",
  target: "octo/app#12",
  params: { text: "Looks good, @sam.\n\n- one\n- two" },
  ...change,
});
const created = () => Response.json({ id: 7, html_url: "https://x.test/12#7" }, { status: 201 });

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function setup(opts: { writes?: boolean; answer?: () => Response | Promise<Response> } = {}) {
  const sent: { url: string; method: string; body: unknown; type: string | null }[] = [];
  const clock = new FakeClock();
  const client = new GitHubClient({
    token: async () => "t",
    clock,
    baseUrl: API,
    writes: opts.writes ?? true,
    fetch: async (url, init) => {
      const type = new Headers(init.headers).get("content-type");
      sent.push({ url, method: String(init.method), body: JSON.parse(String(init.body)), type });
      return (opts.answer ?? created)();
    },
  });
  const connector = new GitHubConnector({ id: "gh", repositories: ["Octo/App"], client, clock });
  return { sent, clock, connector };
}

describe("drafting a comment", () => {
  it("shows the whole text and sends nothing", async () => {
    const { connector, sent } = setup();
    expect(await connector.draft(comment())).toEqual({
      type: "comment",
      target: "Octo/App#12",
      preview: "Comment on Octo/App#12:\n\nLooks good, @sam.\n\n- one\n- two",
      params: { text: "Looks good, @sam.\n\n- one\n- two" },
    });
    expect(sent).toEqual([]);
  });

  it.each<[string, Partial<ActRequest>, RegExp]>([
    ["another type", { type: "merge" }, /only be of type comment/],
    ["another repository", { target: "octo/other#12" }, /not one of this connector's/],
    ["a path in the target", { target: "octo/app/../other#12" }, /not one of this connector's/],
    ["no number", { target: "octo/app" }, /owner\/name#12/],
    ["number 0", { target: "octo/app#0" }, /owner\/name#12/],
    ["no text", { params: {} }, /a text and nothing else/],
    ["something extra", { params: { text: "a", state: "closed" } }, /a text and nothing else/],
    ["blank text", { params: { text: " \n" } }, /empty/],
    ["a text too long", { params: { text: "a".repeat(MAX_COMMENT_CHARS + 1) } }, /longer than/],
    ["a direction override", { params: { text: "a\u202eb" } }, /hidden characters/],
    ["a control character", { params: { text: "a\u0008b" } }, /hidden characters/],
    ["tag characters", { params: { text: "a\u{e0041}b" } }, /hidden characters/],
  ])("refuses %s, for a draft and for an act", async (_name, change, message) => {
    const { connector, sent } = setup();
    await expect(connector.draft(comment(change))).rejects.toThrow(message);
    await expect(connector.act(comment(change), {} as never, signal)).rejects.toThrow(message);
    expect(sent).toEqual([]);
  });
});

describe("posting a comment", () => {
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
    const draft = await host.draft("gh", { ...comment(), params: { ...comment().params } });
    const pending = await approvals.submit({
      title: "Comment",
      summary: draft.preview,
      action: host.actionSpec("gh", draft),
      requested_by: { type: "user", id: "owner" },
      source: "test",
    });
    return { ...s, host, inbox, pending };
  }

  it("sends exactly what was approved, once", async () => {
    const { host, inbox, pending, sent } = await hosted({
      capabilities: ["read", "draft", "act"],
      act_types: ["comment"],
    });
    const approval = await inbox.approve(pending.id, { by: { type: "user", id: "owner" } });
    expect(sent).toEqual([]);
    expect(await host.act(approval)).toEqual({
      ref: "comment:7",
      data: { url: "https://x.test/12#7" },
    });
    await expect(host.act(approval)).rejects.toThrow();
    expect(sent).toEqual([
      {
        url: `${API}/repos/Octo/App/issues/12/comments`,
        method: "POST",
        body: { body: "Looks good, @sam.\n\n- one\n- two" },
        type: "application/json",
      },
    ]);
  });

  it("is off by default, even with an approval", async () => {
    const { host, inbox, pending, sent } = await hosted({});
    const approval = await inbox.approve(pending.id, { by: { type: "user", id: "owner" } });
    await expect(host.act(approval)).rejects.toMatchObject({ reason: "not_enabled" });
    expect(sent).toEqual([]);
  });

  const act = (s: ReturnType<typeof setup>) => s.connector.act(comment(), {} as never, signal);

  it("sends nothing through a client that was not made to write", async () => {
    const s = setup({ writes: false });
    await expect(act(s)).rejects.toThrow(/turned off/);
    expect(s.sent).toEqual([]);
  });

  it("counts as done when only the answer is unreadable", async () => {
    for (const body of ["<html>", "{}"]) {
      expect(await act(setup({ answer: () => new Response(body, { status: 201 }) }))).toEqual({});
    }
  });

  it("does not follow a moved repository", async () => {
    const headers = { location: `${API}/repositories/1/issues/12/comments` };
    for (const status of [301, 307]) {
      const s = setup({ answer: () => new Response(null, { status, headers }) });
      await expect(act(s)).rejects.toMatchObject({
        message: expect.stringMatching(/nothing was sent: .* has moved/),
        uncertain: false,
      });
      expect(s.sent).toHaveLength(1);
    }
  });

  it("says when the comment may have arrived anyway, and never tries twice", async () => {
    for (const answer of [
      () => new Response("{}", { status: 502 }),
      () => new Response("{}", { status: 200 }),
      () => Promise.reject(new TypeError("fetch failed")),
    ]) {
      const s = setup({ answer });
      await expect(act(s)).rejects.toMatchObject({
        message: expect.stringMatching(/may have been done anyway/),
        uncertain: true,
      });
      expect(s.sent).toHaveLength(1);
    }
  });

  it("explains a refusal without quoting GitHub", async () => {
    const refusal = (status: number, headers = {}) =>
      act(setup({ answer: () => new Response('{"message":"quoted"}', { status, headers }) })).then(
        () => "",
        (e: Error) => e.message,
      );
    const where = "/repos/Octo/App/issues/12/comments";
    expect(await refusal(403, { "x-accepted-github-permissions": "issues=write" })).toBe(
      `the GitHub token may not write to ${where} (needs issues=write)`,
    );
    expect(await refusal(404)).toBe(`${where} does not exist or the token cannot see it`);
    expect(await refusal(422)).toBe(`GitHub did not accept the content for ${where}`);
  });

  it("waits out a rate limit like reading does", async () => {
    const s = setup({
      answer: () => new Response("{}", { status: 429, headers: { "retry-after": "30" } }),
    });
    await expect(act(s)).rejects.toMatchObject({ status: "rate_limited", retryAfterMs: 30_000 });
    await expect(act(s)).rejects.toMatchObject({ status: "rate_limited" });
    expect(s.sent).toHaveLength(1);
  });
});
