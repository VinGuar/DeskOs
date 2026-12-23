import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  FakeChatModel,
  FakeClock,
  FakeConnector,
  FakeKeychain,
  makeTempDir,
} from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalGate } from "../approvals/approval-gate.ts";
import { AuditLog } from "../audit/audit-log.ts";
import type { ConnectorConfigInput } from "../connectors/connector.ts";
import { ConnectorHost } from "../connectors/connector-host.ts";
import { UnsentStore } from "../connectors/unsent-store.ts";
import { registerCoreNoteTypes } from "../entities/notes.ts";
import { NoteIndex } from "../search/note-index.ts";
import { SecretStore } from "../secrets/secret-store.ts";
import { NoteSchemaRegistry } from "../vault/schema.ts";
import { Vault } from "../vault/vault.ts";
import { ChatEngine, NoSuchProposalError, ProposalDecidedError } from "./chat-engine.ts";
import type { ChatContextSource, ContextItem, ReplyTarget } from "./context.ts";
import { ConversationStore } from "./conversation-store.ts";
import {
  CHAT_APPROVAL_SOURCE,
  ProposalNotPossibleError,
  WorkspaceProposalActions,
} from "./proposal-actions.ts";
import { InvalidProposalEditError } from "./proposals.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const block = (kind: string, head: string[], body: string) =>
  [`::: proposal ${kind}`, ...head, "---", body, ":::"].join("\n");

const ALL_FOUR = [
  "Done thinking [S1].",
  block("note", ["title: Afternoon plan"], "1. Budget\n2. Call Sam"),
  block(
    "work-item",
    ["title: Send the budget", "due: 2026-12-23", "priority: high"],
    "Numbers first.",
  ),
  block("job", ["title: Tidy the config"], "Split the loader."),
  block("reply", ["to: S1"], "Sam, tomorrow."),
].join("\n");

/** A message source whose items can be answered through the `mail` connector. */
function threadSource(opts: { reply?: boolean } = {}): ChatContextSource & { replies: number } {
  const item: ContextItem = {
    kind: "thread",
    id: "t-42",
    title: "Budget question from Sam",
    text: "Sam: can you send the budget?",
    relevance: "match",
    score: 1,
  };
  const src = {
    label: "Threads",
    kinds: ["thread"],
    replies: 0,
    search: async () => [item],
    resolve: async () => null,
    ...(opts.reply === false
      ? {}
      : {
          replyTarget: async (_kind: string, id: string): Promise<ReplyTarget | null> => {
            src.replies++;
            return id === "t-42" ? { connector: "mail", type: "message.reply", target: id } : null;
          },
        }),
  };
  return src;
}

async function setup(opts: { reply?: boolean; actTypes?: string[] } = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const workspaceId = "ws-a";
  const internalDir = path.join(t.dir, ".deskos");
  const clock = new FakeClock();
  const audit = new AuditLog({ internalDir, workspaceId, clock });
  const approvals = new ApprovalGate({ internalDir, workspaceId, audit, clock });
  await approvals.start();
  cleanups.push(() => approvals.close());
  const inbox = approvals.claimInbox();
  const connectors = new ConnectorHost({
    workspaceId,
    audit,
    approvals,
    secrets: new SecretStore({ internalDir, workspaceId, keychain: new FakeKeychain() }),
    clock,
  });
  const mail = new FakeConnector({ id: "mail", kind: "email" });
  await connectors.add(mail, {
    capabilities: ["read", "draft", "act"],
    act_types: opts.actTypes ?? ["message.reply"],
  });
  const schemas = new NoteSchemaRegistry();
  registerCoreNoteTypes(schemas);
  let n = 0;
  const vault = new Vault({ root: t.dir, clock, schemas, newId: () => `wi-${++n}` });
  const index = new NoteIndex();
  const source = threadSource(opts.reply === false ? { reply: false } : {});
  const errors: unknown[] = [];
  const unsent = new UnsentStore({ internalDir, workspaceId, clock });
  const actions = new WorkspaceProposalActions({
    unsent,
    vault,
    index,
    sources: () => [source],
    connectors,
    approvals,
    onError: (e) => errors.push(e),
  });
  const model = new FakeChatModel(() => ALL_FOUR);
  const store = new ConversationStore({ internalDir, workspaceId, clock });
  const engine = new ChatEngine({
    workspaceId,
    store,
    model,
    audit,
    clock,
    aiEnabled: () => true,
    sources: () => [source],
    proposals: actions,
    onError: (e) => errors.push(e),
  });
  cleanups.push(() => engine.close());
  const ask = async () => {
    // Job mode, so the job proposal stays (talk mode drops it, tested below).
    const h = await engine.ask({ question: "Plan my afternoon around the budget", asJob: true });
    const answer = await h.done;
    return { id: h.conversation_id, mid: answer.id, answer };
  };
  const actionsLog = async () => (await audit.read()).entries.map((e) => e.action);
  return {
    root: t.dir,
    internalDir,
    engine,
    store,
    vault,
    index,
    inbox,
    approvals,
    connectors,
    mail,
    source,
    actions,
    unsent,
    errors,
    ask,
    actionsLog,
    clock,
    audit,
  };
}

async function until(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("Ask proposals: answering never runs one (F13 AC2)", () => {
  it("saves proposals as open, strips them from the text, and does nothing else", async () => {
    const s = await setup();
    const { answer } = await s.ask();
    expect(answer.content).toBe("Done thinking [S1].");
    expect(answer.citations?.map((c) => c.ref)).toEqual(["S1"]);
    expect(answer.proposals?.map((p) => `${p.id}:${p.kind}:${p.status}`)).toEqual([
      "P1:note:open",
      "P2:work-item:open",
      "P3:job:open",
      "P4:reply:open",
    ]);
    expect(s.index.list()).toEqual([]);
    expect(s.inbox.list()).toEqual([]);
    expect(s.mail.calls).toEqual([]);
    expect(s.source.replies).toBe(0);
    expect(await s.actionsLog()).not.toContain("chat.proposal_accepted");
  });
});

describe("Ask proposals: the owner's accept", () => {
  it("saves a note as a plain vault note", async () => {
    const s = await setup();
    const { id, mid } = await s.ask();
    const out = await s.engine.acceptProposal(id, mid, "P1");
    expect(out.proposal).toMatchObject({
      status: "accepted",
      result: {
        view: "note",
        ref: expect.stringMatching(/^Notes\/note-afternoon-plan-[a-z0-9]+\.md$/),
      },
    });
    const ref = out.proposal.result?.ref ?? "";
    expect(readFileSync(path.join(s.root, ref), "utf8")).toBe(
      "# Afternoon plan\n\n1. Budget\n2. Call Sam\n",
    );
    expect(s.index.get(ref)?.status).toBe("plain");
    const saved = await s.store.require(id);
    expect(saved.messages[1]?.proposals?.[0]).toMatchObject({ status: "accepted" });
    expect(await s.actionsLog()).toContain("chat.proposal_accepted");
  });

  it("creates a work item with the owner's edits", async () => {
    const s = await setup();
    const { id, mid } = await s.ask();
    const out = await s.engine.acceptProposal(id, mid, "P2", { priority: "urgent", due: null });
    expect(out.proposal).toMatchObject({ priority: "urgent", result: { view: "work-item" } });
    expect(out.proposal.due).toBeUndefined();
    const listed = s.index.list({ type: "work-item" });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.frontmatter).toMatchObject({
      id: out.proposal.result?.ref,
      title: "Send the budget",
      status: "open",
      priority: "urgent",
    });
    expect(listed[0]?.frontmatter).not.toHaveProperty("due");
  });

  it("returns a job form filled in, creates nothing, and leaves the proposal open", async () => {
    const s = await setup();
    const { id, mid } = await s.ask();
    const out = await s.engine.acceptProposal(id, mid, "P3", { title: "Tidy it" });
    expect(out.prefill).toEqual({ title: "Tidy it", instructions: "Split the loader." });
    expect(out.proposal.status).toBe("open");
    expect((await s.store.require(id)).messages[1]?.proposals?.[2]?.status).toBe("open");
    expect(await s.actionsLog()).toContain("chat.proposal_opened");
    // Opening it again still works; the owner may close the form.
    expect((await s.engine.acceptProposal(id, mid, "P3")).prefill?.title).toBe("Tidy the config");
  });

  it("drafts a reply into the inbox; it is sent only after the owner approves it", async () => {
    const s = await setup();
    const { id, mid } = await s.ask();
    const out = await s.engine.acceptProposal(id, mid, "P4", { body: "Sam, Friday." });
    expect(out.proposal.result?.view).toBe("approvals");
    const pending = s.inbox.list();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: out.proposal.result?.ref,
      source: CHAT_APPROVAL_SOURCE,
      title: "Reply to Budget question from Sam",
      action: { type: "message.reply", target: "mail:t-42", params: { text: "Sam, Friday." } },
    });
    expect(s.mail.calls.map((c) => c.op)).toEqual(["draft"]);
    expect(s.mail.performed).toEqual([]);

    await s.inbox.approve(pending[0]?.id ?? "", { by: { type: "user", id: "owner" } });
    await until(() => s.mail.performed.length === 1);
    expect(s.mail.performed[0]?.req).toEqual({
      type: "message.reply",
      target: "t-42",
      params: { text: "Sam, Friday." },
    });
    expect(s.errors).toEqual([]);
  });

  it("a rejected reply is never sent", async () => {
    const s = await setup();
    const { id, mid } = await s.ask();
    await s.engine.acceptProposal(id, mid, "P4");
    const pending = s.inbox.list()[0];
    await s.inbox.reject(pending?.id ?? "", { by: { type: "user", id: "owner" } });
    await new Promise((r) => setTimeout(r, 30));
    expect(s.mail.performed).toEqual([]);
    expect(s.mail.calls.map((c) => c.op)).toEqual(["draft"]);
  });

  it("an approved reply still needs the act type enabled on the connector", async () => {
    const s = await setup({ actTypes: [] });
    const { id, mid } = await s.ask();
    await s.engine.acceptProposal(id, mid, "P4");
    const pending = s.inbox.list()[0];
    await s.inbox.approve(pending?.id ?? "", { by: { type: "user", id: "owner" } });
    await until(() => s.errors.length === 1);
    expect(s.mail.performed).toEqual([]);
    expect(await s.actionsLog()).toContain("act.denied");
    expect(s.unsent.list()).toMatchObject([
      { state: "failed", reason: expect.stringMatching(/not_enabled/) },
    ]);
  });

  /** A reply draft waiting in the inbox. */
  async function waiting(s: Awaited<ReturnType<typeof setup>>) {
    const { id, mid } = await s.ask();
    await s.engine.acceptProposal(id, mid, "P4", { body: "Sam, Friday." });
    const pending = s.inbox.list()[0];
    if (!pending) throw new Error("nothing in the inbox");
    return pending;
  }
  const by = { type: "user", id: "owner" } as const;
  const reopen = async (s: Awaited<ReturnType<typeof setup>>) => {
    const store = new UnsentStore({ internalDir: s.internalDir, workspaceId: "ws-a" });
    await store.start();
    return store;
  };

  it("says before the approval why a reply could not be sent", async () => {
    const s = await setup();
    const pending = await waiting(s);
    expect(s.actions.blocked(pending)).toBeNull();
    const on = { capabilities: ["read", "draft", "act"], act_types: ["message.reply"] } as const;
    const why = async (config: ConnectorConfigInput) => {
      await s.connectors.configure("mail", config);
      return s.actions.blocked(pending);
    };
    const off = /turned off for the connector "mail".*"message\.reply" to its act_types/;
    expect(await why({})).toMatch(off);
    expect(await why({ capabilities: [...on.capabilities], act_types: ["other"] })).toMatch(off);
    const enabled = { capabilities: [...on.capabilities], act_types: [...on.act_types] };
    expect(await why({ ...enabled, enabled: false })).toMatch(/"mail" is turned off/);
    expect(await why(enabled)).toBeNull();
    s.mail.failNext("health", "unauthorized");
    await s.connectors.checkHealth("mail");
    expect(s.actions.blocked(pending)).toMatch(/not signed in/);
    await s.connectors.checkHealth("mail");
    s.approvals.pause();
    expect(s.actions.blocked(pending)).toMatch(/paused/);
    // Requests from elsewhere are not sent this way, so nothing is said about them.
    expect(s.actions.blocked({ ...pending, source: "garden/beds" })).toBeNull();
    s.approvals.resume();
    await s.connectors.remove("mail");
    expect(s.actions.blocked(pending)).toMatch(/no connector "mail"/);
    await s.connectors.add(
      new FakeConnector({ id: "mail", kind: "email", capabilities: ["read", "draft"] }),
      enabled,
    );
    expect(s.actions.blocked(pending)).toMatch(/cannot send anything/);
  });

  it("keeps a reply that was not sent, with its text, until it is dismissed", async () => {
    const s = await setup();
    const pending = await waiting(s);
    s.mail.failNext("act", "error");
    await s.inbox.approve(pending.id, { by });
    await until(() => s.errors.length === 1);
    expect(s.unsent.list()).toMatchObject([
      {
        id: pending.id,
        title: "Reply to Budget question from Sam",
        summary: pending.summary,
        state: "failed",
        reason: "source is down",
      },
    ]);
    // It is still there after a restart, and gone for good once dismissed.
    expect((await reopen(s)).list()).toEqual(s.unsent.list());
    expect(await s.unsent.dismiss(pending.id)).toBe(true);
    expect(await s.unsent.dismiss(pending.id)).toBe(false);
    expect((await reopen(s)).list()).toEqual([]);
  });

  it("keeps a reply approved while DeskOS was stopping, as not sent", async () => {
    const s = await setup();
    const pending = await waiting(s);
    s.actions.close();
    await s.inbox.approve(pending.id, { by });
    await until(() => s.unsent.list().length === 1);
    expect(s.unsent.list()[0]).toMatchObject({ id: pending.id, state: "failed" });
    expect(s.unsent.list()[0]?.reason).toMatch(/stopping/);
    expect(s.mail.calls.some((c) => c.op === "act")).toBe(false);
  });

  it("says when a reply may have been sent: no answer in time, or an unreadable one", async () => {
    const s = await setup();
    const pending = await waiting(s);
    s.mail.failNext("act", "hang");
    await s.inbox.approve(pending.id, { by });
    await until(() => s.mail.calls.some((c) => c.op === "act"));
    // Being sent is not a failure yet, and cannot be dismissed.
    expect(s.unsent.list()).toEqual([]);
    expect(await s.unsent.dismiss(pending.id)).toBe(false);
    await s.clock.tick(60_000);
    await until(() => s.unsent.list().length === 1);
    expect(s.unsent.list()[0]).toMatchObject({
      state: "uncertain",
      reason: expect.stringMatching(/may have been done anyway/),
    });
    const second = await waiting(s);
    s.mail.failNext("act", "malformed");
    await s.inbox.approve(second.id, { by });
    await until(() => s.unsent.list().length === 2);
    expect(s.unsent.list().map((u) => u.state)).toEqual(["uncertain", "uncertain"]);
  });

  it("a send cut off by a crash shows up as uncertain at the next start", async () => {
    const s = await setup();
    const pending = await waiting(s);
    s.mail.failNext("act", "hang");
    await s.inbox.approve(pending.id, { by });
    await until(() => s.mail.calls.some((c) => c.op === "act"));
    const next = await reopen(s);
    expect(next.list()).toMatchObject([
      { id: pending.id, state: "uncertain", reason: "DeskOS stopped while this was being sent" },
    ]);
  });

  it("a reply that went through leaves nothing behind", async () => {
    const s = await setup();
    const pending = await waiting(s);
    await s.inbox.approve(pending.id, { by });
    await until(() => s.mail.performed.length === 1);
    const folder = path.join(s.internalDir, "unsent");
    await until(() => readdirSync(folder).length === 0);
    expect(s.unsent.list()).toEqual([]);
  });

  it("does not send when it cannot be tracked, and skips records it cannot read", async () => {
    const s = await setup();
    const pending = await waiting(s);
    writeFileSync(path.join(s.internalDir, "unsent"), "a file, not a folder");
    await s.inbox.approve(pending.id, { by });
    await until(() => s.unsent.list().length === 1);
    expect(s.mail.performed).toEqual([]);
    expect(s.unsent.list()[0]?.state).toBe("failed");

    const other = await setup();
    mkdirSync(path.join(other.internalDir, "unsent"), { recursive: true });
    writeFileSync(path.join(other.internalDir, "unsent", "bad.json"), "{");
    expect((await reopen(other)).list()).toEqual([]);
  });

  it("re-attaches to reply drafts still in the inbox after a restart", async () => {
    const s = await setup();
    const { id, mid } = await s.ask();
    await s.engine.acceptProposal(id, mid, "P4");
    s.actions.close();
    const again = new WorkspaceProposalActions({
      unsent: s.unsent,
      vault: s.vault,
      index: s.index,
      sources: () => [s.source],
      connectors: s.connectors,
      approvals: s.approvals,
    });
    again.start();
    const pending = s.inbox.list()[0];
    await s.inbox.approve(pending?.id ?? "", { by: { type: "user", id: "owner" } });
    await until(() => s.mail.performed.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(s.mail.performed).toHaveLength(1);
  });

  it("says plainly when a reply cannot be drafted, and changes nothing", async () => {
    const s = await setup({ reply: false });
    const { id, mid } = await s.ask();
    await expect(s.engine.acceptProposal(id, mid, "P4")).rejects.toThrow(ProposalNotPossibleError);
    expect(s.inbox.list()).toEqual([]);
    expect(s.mail.calls).toEqual([]);
    expect((await s.store.require(id)).messages[1]?.proposals?.[3]?.status).toBe("open");
    expect(await s.actionsLog()).toContain("chat.proposal_failed");
  });

  it("uses each proposal at most once, and a dismissed one cannot be accepted", async () => {
    const s = await setup();
    const { id, mid } = await s.ask();
    const [a, b] = await Promise.allSettled([
      s.engine.acceptProposal(id, mid, "P2"),
      s.engine.acceptProposal(id, mid, "P2"),
    ]);
    expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect(s.index.list({ type: "work-item" })).toHaveLength(1);
    expect(await s.engine.dismissProposal(id, mid, "P1")).toMatchObject({ status: "dismissed" });
    await expect(s.engine.acceptProposal(id, mid, "P1")).rejects.toThrow(ProposalDecidedError);
    await expect(s.engine.dismissProposal(id, mid, "P1")).rejects.toThrow(ProposalDecidedError);
    expect(s.index.list()).toHaveLength(1);
  });

  it("refuses unknown ids, questions, and bad edits", async () => {
    const s = await setup();
    const { id, mid, answer } = await s.ask();
    const question = (await s.store.require(id)).messages[0]?.id ?? "";
    await expect(s.engine.acceptProposal(id, mid, "P9")).rejects.toThrow(NoSuchProposalError);
    await expect(s.engine.acceptProposal(id, question, "P1")).rejects.toThrow(NoSuchProposalError);
    await expect(s.engine.acceptProposal(id, "nope", "P1")).rejects.toThrow(NoSuchProposalError);
    await expect(s.engine.acceptProposal(id, mid, "P4", { title: "x" })).rejects.toThrow(
      InvalidProposalEditError,
    );
    expect(answer.proposals).toHaveLength(4);
    expect(s.index.list()).toEqual([]);
  });

  it("without proposal actions, only job proposals work", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, ".deskos");
    const audit = new AuditLog({ internalDir, workspaceId: "w" });
    const engine = new ChatEngine({
      workspaceId: "w",
      store: new ConversationStore({ internalDir, workspaceId: "w" }),
      model: new FakeChatModel(() => ALL_FOUR),
      audit,
      aiEnabled: () => true,
    });
    cleanups.push(() => engine.close());
    const h = await engine.ask({ question: "plan", asJob: true });
    const answer = await h.done;
    // No sources: the reply names S1, which was never sent, so it stays text.
    expect(answer.proposals?.map((p) => p.kind)).toEqual(["note", "work-item", "job"]);
    await expect(engine.acceptProposal(h.conversation_id, answer.id, "P1")).rejects.toThrow(
      ProposalNotPossibleError,
    );
    expect((await engine.acceptProposal(h.conversation_id, answer.id, "P3")).prefill).toBeTruthy();
  });
});

describe("Agent on: make this a job", () => {
  async function engineWith(
    startJob?: (i: {
      title: string;
      instructions: string;
    }) => Promise<{ ref: string; view: string }>,
  ) {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, ".deskos");
    const audit = new AuditLog({ internalDir, workspaceId: "w" });
    const twoJobs = `${ALL_FOUR}\n::: proposal job\ntitle: Second job\n---\nDo more.\n:::`;
    const model = new FakeChatModel(() => twoJobs);
    const engine = new ChatEngine({
      workspaceId: "w",
      store: new ConversationStore({ internalDir, workspaceId: "w" }),
      model,
      audit,
      aiEnabled: () => true,
      proposals: {
        saveNote: async () => ({ ref: "n", view: "note" }),
        createWorkItem: async () => ({ ref: "w", view: "work-item" }),
        draftReply: async () => ({ ref: "r", view: "approvals" }),
        ...(startJob ? { startJob } : {}),
      },
    });
    cleanups.push(() => engine.close());
    return { engine, model, audit };
  }

  it("plain conversation drops job proposals; a job request keeps exactly one", async () => {
    const { engine, model } = await engineWith();
    const talk = await (await engine.ask({ question: "plan" })).done;
    expect(talk.proposals?.map((p) => p.kind)).toEqual(["note", "work-item"]);
    const h = await engine.ask({ question: "plan", asJob: true });
    const job = await h.done;
    expect(job.proposals?.filter((p) => p.kind === "job")).toHaveLength(1);
    const c = await engine.get(h.conversation_id);
    expect(c?.messages[0]).toMatchObject({ role: "user", as_job: true });
    expect(model.calls[0]?.system).toContain("write no job proposal");
    expect(model.calls[1]?.system).toContain("turned on Agent: they want this request done");
    // Job cards must not ask agents for what they cannot do.
    expect(model.calls[1]?.system).toContain("cannot run commands, tests, or installs");
  });

  it("Start queues the job through the workspace and links the card to it", async () => {
    const started: { title: string; instructions: string }[] = [];
    const { engine, audit } = await engineWith(async (i) => {
      started.push(i);
      return { ref: "job-42", view: "job" };
    });
    const h = await engine.ask({ question: "plan", asJob: true });
    const answer = await h.done;
    const job = answer.proposals?.find((p) => p.kind === "job");
    const out = await engine.acceptProposal(
      h.conversation_id,
      answer.id,
      job?.id ?? "",
      {},
      { start: true },
    );
    expect(started).toEqual([{ title: job?.title, instructions: job?.body }]);
    expect(out.proposal).toMatchObject({
      status: "accepted",
      result: { ref: "job-42", view: "job" },
    });
    expect(out.prefill).toBeUndefined();
    // Used once.
    await expect(
      engine.acceptProposal(h.conversation_id, answer.id, job?.id ?? "", {}, { start: true }),
    ).rejects.toThrow();
    const actions = (await audit.read({ action: "chat.proposal_accepted" })).entries;
    expect(actions[0]?.refs?.outputs).toEqual(["job:job-42"]);
  });

  it("Start without a way to start jobs says so", async () => {
    const { engine } = await engineWith();
    const h = await engine.ask({ question: "plan", asJob: true });
    const answer = await h.done;
    const job = answer.proposals?.find((p) => p.kind === "job");
    await expect(
      engine.acceptProposal(h.conversation_id, answer.id, job?.id ?? "", {}, { start: true }),
    ).rejects.toThrow(ProposalNotPossibleError);
  });
});

describe("Ask redaction (SPEC 9.6)", () => {
  it("never sends or stores a secret from the data or the question", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const internalDir = path.join(t.dir, ".deskos");
    const audit = new AuditLog({ internalDir, workspaceId: "w" });
    const secret = `gh${"p_"}${"k7Q2".repeat(9)}`;
    const pass = `pw${"9x".repeat(5)}`;
    const source: ChatContextSource = {
      label: "Notes",
      kinds: ["note"],
      search: async () => [
        {
          kind: "note",
          id: "env.md",
          title: `token ${secret}`,
          text: `Use DB_PASSWORD=${pass} and token ${secret}.`,
          relevance: "match",
          score: 1,
        },
      ],
      resolve: async () => null,
    };
    const model = new FakeChatModel();
    const store = new ConversationStore({ internalDir, workspaceId: "w" });
    const engine = new ChatEngine({
      workspaceId: "w",
      store,
      model,
      audit,
      aiEnabled: () => true,
      sources: () => [source],
    });
    cleanups.push(() => engine.close());
    const h = await engine.ask({ question: `why does ${secret} fail?` });
    const answer = await h.done;
    const sentText = JSON.stringify(model.calls);
    expect(sentText).not.toContain(secret);
    expect(sentText).not.toContain(pass);
    expect(sentText).toContain("[redacted]");
    // Title and two in the text; the question was cleaned when it was saved.
    expect(answer.sent?.redacted).toBe(3);
    expect((await store.require(h.conversation_id)).messages[0]?.content).toBe(
      "why does [redacted] fail?",
    );
    const file = readFileSync(path.join(store.dir, `${h.conversation_id}.json`), "utf8");
    expect(file).not.toContain(secret);
    expect(readFileSync(path.join(internalDir, "audit.jsonl"), "utf8")).not.toContain(secret);
    const sent = (await audit.read({ action: "chat.sent" })).entries[0];
    expect(sent?.data).toMatchObject({ redacted: 3 });
  });
});
