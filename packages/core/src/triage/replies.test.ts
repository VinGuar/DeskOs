import path from "node:path";
import { FakeClock, FakeConnector, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalGate } from "../approvals/approval-gate.ts";
import { AuditLog } from "../audit/audit-log.ts";
import type { Capability } from "../capabilities.ts";
import { ConnectorHost } from "../connectors/connector-host.ts";
import { UnsentStore } from "../connectors/unsent-store.ts";
import { SecretStore } from "../secrets/secret-store.ts";
import type { TriageItem } from "./item.ts";
import type { RankedTriageItem } from "./rank.ts";
import {
  ReplyNotPossibleError,
  ReplyWaitingError,
  TRIAGE_APPROVAL_SOURCE,
  TriageReplies,
} from "./replies.ts";
import { NoSuchTriageItemError, TriageItemChangedError } from "./suggestion-runs.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const OWNER = { type: "user", id: "owner" } as const;
const item = (id: string, change: Partial<TriageItem> = {}): TriageItem => ({
  id: `team/message:${id}`,
  thread: `team/${id}`,
  kind: "message",
  title: `Sam in ${id}`,
  from_me: false,
  signals: [],
  reply: { connector: "team", type: "message", target: id },
  evidence: [{ id: `team/message:${id}`, provider: "Chatter", title: "Sam" }],
  ...change,
});
const about = ({ thread, id }: TriageItem, text = "Friday works.") => ({ thread, item: id, text });

async function setup(items: TriageItem[], capabilities: Capability[] = ["read", "draft", "act"]) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const workspaceId = "ws";
  const internalDir = path.join(t.dir, ".deskos");
  const clock = new FakeClock(Date.parse("2026-12-30T12:00:00Z"));
  const audit = new AuditLog({ internalDir, workspaceId, clock });
  const approvals = new ApprovalGate({ internalDir, workspaceId, audit, clock });
  await approvals.start();
  cleanups.push(() => approvals.close());
  const inbox = approvals.claimInbox();
  const secrets = new SecretStore({ internalDir, workspaceId, keychain: new FakeKeychain() });
  const connectors = new ConnectorHost({ workspaceId, audit, approvals, secrets, clock });
  const team = new FakeConnector({ id: "team", kind: "chat" });
  await connectors.add(team, { capabilities, act_types: ["message"] });
  const unsent = new UnsentStore({ internalDir, workspaceId, clock });
  const errors: unknown[] = [];
  const make = () =>
    new TriageReplies({
      list: { read: async () => items as RankedTriageItem[] },
      connectors,
      approvals,
      unsent,
      onError: (e) => errors.push(e),
    });
  return { replies: make(), make, inbox, approvals, connectors, team, unsent, errors };
}

describe("TriageReplies", () => {
  it("puts the owner's text in the inbox and sends it once approved", async () => {
    const one = item("C1:7");
    const s = await setup([one]);
    expect(s.replies.follow([one])).toEqual([{ can_reply: true, reply_request: null }]);
    const pending = await s.replies.draft(about(one, "  Friday\n[works]. "), OWNER);
    expect(s.inbox.list()).toMatchObject([
      {
        id: pending.id,
        title: "Reply to Sam in C1:7",
        source: TRIAGE_APPROVAL_SOURCE,
        action: { type: "message", target: "team:C1:7", params: { text: "  Friday\n[works]. " } },
      },
    ]);
    expect(s.replies.follow([one])).toEqual([{ can_reply: true, reply_request: pending.id }]);
    expect(s.team.performed).toEqual([]);

    await s.inbox.approve(pending.id, { by: OWNER });
    await expect.poll(() => s.team.performed.length, { timeout: 10_000 }).toBe(1);
    expect(s.team.performed[0]?.req.params).toEqual({ text: "  Friday\n[works]. " });
    expect(s.replies.follow([one])[0]?.reply_request).toBeNull();
    expect(s.errors).toEqual([]);
  });

  it("sends nothing that was rejected, and then takes another", async () => {
    const one = item("C1:7");
    const s = await setup([one]);
    const { id } = await s.replies.draft(about(one), OWNER);
    await s.inbox.reject(id, { by: OWNER });
    const again = await s.replies.draft(about(one), OWNER);
    expect(again.id).not.toBe(id);
    expect(s.team.performed).toEqual([]);
  });

  it("makes one request per place, however often it is asked", async () => {
    const [one, two] = [item("C1:7"), item("C1:8")];
    const s = await setup([one, two]);
    const all = await Promise.allSettled([
      s.replies.draft(about(one), OWNER),
      s.replies.draft(about(one), OWNER),
      s.replies.draft(about(two), OWNER),
    ]);
    expect(all.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    const [first, second] = all as [
      PromiseFulfilledResult<{ id: string }>,
      PromiseRejectedResult,
      unknown,
    ];
    expect(second.reason).toBeInstanceOf(ReplyWaitingError);
    expect(second.reason).toMatchObject({ request: first.value.id });
    expect(s.inbox.list()).toHaveLength(2);
  });

  it("refuses what is gone, not seen, empty, or cannot be answered", async () => {
    const [one, mute] = [item("C1:7"), item("C1:8")];
    const { reply: _, ...unanswerable } = mute;
    const s = await setup([one, unanswerable]);
    const draft = (change: object) => s.replies.draft({ ...about(one), ...change }, OWNER);
    await expect(draft({ thread: "team/none" })).rejects.toBeInstanceOf(NoSuchTriageItemError);
    await expect(draft({ item: "team/other" })).rejects.toBeInstanceOf(TriageItemChangedError);
    await expect(draft({ text: " \n" })).rejects.toBeInstanceOf(ReplyNotPossibleError);
    await expect(s.replies.draft(about(mute), OWNER)).rejects.toBeInstanceOf(ReplyNotPossibleError);
    expect(s.replies.follow([unanswerable])).toEqual([{ can_reply: false, reply_request: null }]);
    expect(s.team.calls).toEqual([]);
    expect(s.inbox.list()).toEqual([]);
  });

  it("says why its connector drafts none", async () => {
    const one = item("C1:7");
    const off = await setup([one], ["read"]);
    expect(off.replies.follow([one])).toEqual([{ can_reply: false, reply_request: null }]);
    await expect(off.replies.draft(about(one), OWNER)).rejects.toThrow(/draft is turned off/);
    const down = await setup([one]);
    down.team.failNext("draft", "error");
    const refused = down.replies.draft(about(one), OWNER);
    await expect(refused).rejects.toBeInstanceOf(ReplyNotPossibleError);
    await expect(refused).rejects.toThrow("source is down");
    expect(down.inbox.list()).toEqual([]);
  });

  it("tells that approving would send nothing while sending is off", async () => {
    const one = item("C1:7");
    const s = await setup([one], ["read", "draft"]);
    const pending = await s.replies.draft(about(one), OWNER);
    expect(s.replies.blocked(pending)).toMatch(/turned off/);
    expect(s.replies.blocked({ ...pending, source: "chat" })).toBeNull();
  });

  it("sends one that waited over a restart, and none after it closed", async () => {
    const [one, two] = [item("C1:7"), item("C1:8")];
    const s = await setup([one, two]);
    const first = await s.replies.draft(about(one), OWNER);
    s.replies.close();
    await s.inbox.approve(first.id, { by: OWNER });
    await expect.poll(() => s.unsent.list().length, { timeout: 10_000 }).toBe(1);
    expect(s.team.performed).toEqual([]);

    const second = await s.replies.draft(about(two), OWNER);
    const next = s.make();
    next.start();
    await s.inbox.approve(second.id, { by: OWNER });
    await expect.poll(() => s.team.performed.length, { timeout: 10_000 }).toBe(1);
    expect(s.team.performed[0]?.req.target).toBe("C1:8");
  });
});
