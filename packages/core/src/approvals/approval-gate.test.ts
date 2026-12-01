import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FAKE_CLOCK_EPOCH, FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLog } from "../audit/audit-log.ts";
import { WorkspaceMismatchError } from "../entities/jobs.ts";
import { type BusEvent, EventBus } from "../events/bus.ts";
import { CorruptRecordError } from "../storage/json-store.ts";
import {
  type ActionSpecInput,
  type Approval,
  ApprovalDeniedError,
  ApprovalGate,
  type ApprovalInbox,
  DEFAULT_APPROVAL_TTL_MS,
  NotPendingError,
  type SubmitInput,
  SWEEP_INTERVAL_MS,
} from "./approval-gate.ts";

const cleanups: (() => void)[] = [];
const gates: ApprovalGate[] = [];
afterEach(() => {
  for (const g of gates.splice(0)) g.close();
  for (const c of cleanups.splice(0)) c();
});

const owner = { type: "user", id: "owner" } as const;
const feature = { type: "feature", id: "notes-digest" } as const;
const at = (ms: number) => new Date(FAKE_CLOCK_EPOCH + ms).toISOString();

// Assembled at runtime so secret scanners never see a literal.
const fakePassword = ["hunter", "2", "xyz"].join("-");

const send: ActionSpecInput = {
  type: "message.send",
  target: "chat:team-room",
  params: { text: "Shipping notes are ready", attachments: ["notes.md"] },
};

function input(over: Partial<SubmitInput> = {}): SubmitInput {
  return {
    title: "Post notes to team room",
    action: send,
    requested_by: feature,
    source: "notes-digest",
    ...over,
  };
}

function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const internalDir = path.join(t.dir, ".deskos");
  const clock = new FakeClock();
  const bus = new EventBus({ clock });
  const events: BusEvent[] = [];
  bus.subscribe("approval.*", (e) => {
    events.push(e);
  });
  const errors: unknown[] = [];
  let n = 0;
  const newId = () => `id-${++n}`;
  const audit = new AuditLog({ internalDir, workspaceId: "ws-1", clock, newId });
  const make = async (workspaceId = "ws-1", dir = internalDir) => {
    const log =
      workspaceId === "ws-1" && dir === internalDir
        ? audit
        : new AuditLog({ internalDir: dir, workspaceId, clock, newId });
    const gate = new ApprovalGate({
      internalDir: dir,
      workspaceId,
      audit: log,
      clock,
      bus,
      newId,
      onError: (e) => errors.push(e),
    });
    gates.push(gate);
    await gate.start();
    return gate;
  };
  const auditActions = async () => (await audit.read()).entries.map((e) => e.action);
  return { internalDir, clock, audit, events, errors, make, auditActions, t };
}

async function approved(gate: ApprovalGate, inbox: ApprovalInbox, over: Partial<SubmitInput> = {}) {
  const pending = await gate.submit(input(over));
  const approval = await inbox.approve(pending.id, { by: owner });
  return { pending, approval };
}

describe("ApprovalGate request and decide", () => {
  it("stores a pending action with a hash of exactly what will run", async () => {
    const { make, internalDir, events, audit } = setup();
    const gate = await make();
    const pending = await gate.submit(input({ summary: "Posts one message" }));
    expect(pending).toMatchObject({
      id: "id-1",
      workspace_id: "ws-1",
      requested_by: feature,
      title: "Post notes to team room",
      summary: "Posts one message",
      action: send,
      expires_at: at(7 * 86_400_000),
    });
    expect(pending.payload_hash).toMatch(/^[0-9a-f]{64}$/);
    const file = path.join(internalDir, "approvals", "id-1.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(pending);
    expect(gate.list()).toEqual([pending]);
    const [entry] = (await audit.read()).entries;
    expect(entry).toMatchObject({
      action: "approval.requested",
      actor: feature,
      target: "chat:team-room",
    });
    expect(events.map((e) => [e.topic, e.payload])).toEqual([
      ["approval.requested", expect.objectContaining({ pending_id: "id-1", pending_count: 1 })],
    ]);
  });

  it("the stored request shares nothing with the caller and cannot be edited", async () => {
    const { make } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const params = { text: "original", nested: { to: ["a"] }, when: new Date(FAKE_CLOCK_EPOCH) };
    const pending = await gate.submit(input({ action: { ...send, params } }));
    params.text = "edited";
    params.nested.to.push("b");
    const [shown] = gate.list();
    expect(shown?.action.params).toEqual({
      text: "original",
      nested: { to: ["a"] },
      when: at(0),
    });
    expect(Object.isFrozen(shown)).toBe(true);
    expect(Object.isFrozen(shown?.action.params)).toBe(true);
    expect(() => {
      (pending.action.params as Record<string, unknown>).text = "sneaky";
    }).toThrow(TypeError);
    const approval = await inbox.approve(pending.id, { by: owner });
    expect(approval.action.params).toEqual(shown?.action.params);
    // The edited caller object no longer matches what was approved.
    await expect(
      gate.execute(approval, { ...send, params }, async () => "ran"),
    ).rejects.toMatchObject({ reason: "mismatch" });
  });

  it("refuses params JSON cannot represent", async () => {
    const { make, auditActions } = setup();
    const gate = await make();
    await expect(gate.submit(input({ action: { ...send, params: { n: 10n } } }))).rejects.toThrow(
      TypeError,
    );
    expect(gate.list()).toEqual([]);
    expect(await auditActions()).toEqual([]);
  });

  it("approve issues a frozen Approval, deletes the record, and audits the full request", async () => {
    const { make, internalDir, audit, events } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const pending = await gate.submit(input());
    const waiting = gate.awaitDecision(pending.id);
    const approval = await inbox.approve(pending.id, { by: owner, note: "ok" });
    expect(approval).toMatchObject({
      kind: "approval",
      pending_id: pending.id,
      workspace_id: "ws-1",
      payload_hash: pending.payload_hash,
      approved_by: owner,
      requested_by: feature,
      approved_at: at(0),
      expires_at: at(DEFAULT_APPROVAL_TTL_MS),
      note: "ok",
    });
    expect(Object.isFrozen(approval)).toBe(true);
    expect(Object.isFrozen(approval.action.params)).toBe(true);
    expect(() => {
      (approval as { expires_at: string }).expires_at = at(10 ** 9);
    }).toThrow(TypeError);
    expect(await waiting).toBe(approval);
    expect(await gate.awaitDecision(pending.id)).toBe(approval);
    expect(existsSync(path.join(internalDir, "approvals", `${pending.id}.json`))).toBe(false);
    expect(gate.list()).toEqual([]);
    const resolved = (await audit.read({ action: "approval.approved" })).entries[0];
    expect(resolved).toMatchObject({
      actor: owner,
      data: { pending, approval_id: approval.id, note: "ok" },
    });
    expect(events.at(-1)?.payload).toEqual({
      pending_id: pending.id,
      outcome: "approved",
      pending_count: 0,
    });
  });

  it("request resolves with the decision (SPEC 4.5 shape)", async () => {
    const { make } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const decision = gate.request(input());
    // submit writes to disk first; poll in real time until it reaches the inbox.
    for (let i = 0; i < 300 && inbox.list().length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const [pending] = inbox.list();
    const rejection = await inbox.reject(pending?.id as string, { by: owner, note: "not now" });
    expect(await decision).toBe(rejection);
    expect(rejection).toMatchObject({
      kind: "rejection",
      reason: "rejected",
      by: owner,
      note: "not now",
    });
  });

  it("the requester can cancel; a cancelled request cannot be approved", async () => {
    const { make, auditActions } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const pending = await gate.submit(input());
    const rejection = await gate.cancel(pending.id, feature);
    expect(rejection).toMatchObject({ reason: "cancelled", by: feature });
    await expect(inbox.approve(pending.id, { by: owner })).rejects.toThrow(NotPendingError);
    expect(await auditActions()).toEqual(["approval.requested", "approval.cancelled"]);
  });

  it("only one of two racing decisions wins", async () => {
    const { make } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const pending = await gate.submit(input());
    const results = await Promise.allSettled([
      inbox.approve(pending.id, { by: owner }),
      inbox.reject(pending.id, { by: owner }),
      gate.cancel(pending.id, feature),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(
      results
        .filter((r) => r.status === "rejected")
        .map((r) => (r as PromiseRejectedResult).reason),
    ).toEqual([expect.any(NotPendingError), expect.any(NotPendingError)]);
  });

  it("awaitDecision on an unknown id throws NotPendingError", async () => {
    const { make } = setup();
    const gate = await make();
    await expect(gate.awaitDecision("nope")).rejects.toThrow(NotPendingError);
  });

  it("validates requests", async () => {
    const { make } = setup();
    const gate = await make();
    await expect(gate.submit(input({ action: { ...send, type: "Not Dotted" } }))).rejects.toThrow();
    await expect(gate.submit(input({ action: { ...send, target: "" } }))).rejects.toThrow();
    await expect(gate.submit(input({ ttlMs: 0 }))).rejects.toThrow(/ttlMs/);
    await expect(
      gate.submit(input({ requested_by: { type: "robot" as "user", id: "x" } })),
    ).rejects.toThrow();
  });

  it("must be started, and its audit log must be the same workspace", async () => {
    const { internalDir, audit, make } = setup();
    const gate = new ApprovalGate({ internalDir, workspaceId: "ws-1", audit });
    expect(() => gate.list()).toThrow(/start/);
    await expect(gate.submit(input())).rejects.toThrow(/start/);
    expect(() => new ApprovalGate({ internalDir, workspaceId: "ws-2", audit })).toThrow(
      /another workspace/,
    );
    const started = await make();
    await expect(started.start()).rejects.toThrow(/already started/);
  });
});

describe("ApprovalGate execute", () => {
  it("runs the act once with a matching approval and audits start and outcome", async () => {
    const { make, auditActions, audit } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const { approval } = await approved(gate, inbox);
    let runs = 0;
    const result = await gate.execute(approval, send, async () => {
      runs++;
      return "sent";
    });
    expect(result).toBe("sent");
    expect(runs).toBe(1);
    expect(await auditActions()).toEqual([
      "approval.requested",
      "approval.approved",
      "act.started",
      "act.executed",
    ]);
    const [done] = (await audit.read({ action: "act.executed" })).entries;
    expect(done).toMatchObject({
      actor: feature,
      outcome: "ok",
      target: "chat:team-room",
      refs: { inputs: [approval.id, approval.pending_id] },
    });
  });

  it("accepts the same action with keys in another order", async () => {
    const { make } = setup();
    const gate = await make();
    const { approval } = await approved(gate, gate.claimInbox());
    const reordered = {
      params: { attachments: ["notes.md"], text: "Shipping notes are ready" },
      target: send.target,
      type: send.type,
    };
    await expect(gate.execute(approval, reordered, async () => 1)).resolves.toBe(1);
  });

  it("is single use", async () => {
    const { make, audit } = setup();
    const gate = await make();
    const { approval } = await approved(gate, gate.claimInbox());
    await gate.execute(approval, send, async () => {});
    let ran = false;
    await expect(
      gate.execute(approval, send, async () => {
        ran = true;
      }),
    ).rejects.toMatchObject({ reason: "used" });
    expect(ran).toBe(false);
    expect((await audit.read({ action: "act.denied" })).entries[0]).toMatchObject({
      outcome: "denied",
      data: { reason: "used", approval_id: approval.id },
    });
  });

  it("two concurrent executes with one approval run the act exactly once", async () => {
    const { make } = setup();
    const gate = await make();
    const { approval } = await approved(gate, gate.claimInbox());
    let runs = 0;
    const results = await Promise.allSettled([
      gate.execute(approval, send, async () => runs++),
      gate.execute(approval, send, async () => runs++),
    ]);
    expect(runs).toBe(1);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it.each<[string, (a: ActionSpecInput) => unknown]>([
    ["changed text", (a) => ({ ...a, params: { ...a.params, text: "Something else" } })],
    ["changed target", (a) => ({ ...a, target: "chat:everyone" })],
    ["changed type", (a) => ({ ...a, type: "message.delete" })],
    ["added param", (a) => ({ ...a, params: { ...a.params, cc: "x" } })],
    ["dropped param", (a) => ({ ...a, params: { text: "Shipping notes are ready" } })],
    ["not an action", () => "message.send"],
    ["unencodable param", (a) => ({ ...a, params: { ...a.params, n: Number.NaN } })],
  ])("an edit after approval (%s) is denied and burns the approval", async (_name, edit) => {
    const { make } = setup();
    const gate = await make();
    const { approval } = await approved(gate, gate.claimInbox());
    let ran = false;
    const act = async () => {
      ran = true;
    };
    await expect(gate.execute(approval, edit(send) as ActionSpecInput, act)).rejects.toMatchObject({
      reason: "mismatch",
    });
    await expect(gate.execute(approval, send, act)).rejects.toMatchObject({ reason: "used" });
    expect(ran).toBe(false);
  });

  it("an approval expires", async () => {
    const { make, clock } = setup();
    const gate = await make();
    const { approval } = await approved(gate, gate.claimInbox());
    // Jump without firing the sweep timer, so the execute-time check is what catches it.
    clock.setTime(FAKE_CLOCK_EPOCH + DEFAULT_APPROVAL_TTL_MS);
    await expect(gate.execute(approval, send, async () => {})).rejects.toMatchObject({
      reason: "expired",
    });
    await gate.sweep();
    await expect(gate.execute(approval, send, async () => {})).rejects.toMatchObject({
      reason: "not_issued",
    });
  });

  it("the kill switch denies acts without burning the approval", async () => {
    const { make } = setup();
    const gate = await make();
    const { approval } = await approved(gate, gate.claimInbox());
    gate.pause();
    expect(gate.paused).toBe(true);
    await expect(gate.execute(approval, send, async () => {})).rejects.toMatchObject({
      reason: "paused",
    });
    gate.resume();
    await expect(gate.execute(approval, send, async () => "ok")).resolves.toBe("ok");
  });

  it("a failing act is audited as an error, rethrown, and still uses the approval", async () => {
    const { make, audit } = setup();
    const gate = await make();
    const { approval } = await approved(gate, gate.claimInbox());
    await expect(
      gate.execute(approval, send, async () => {
        throw new Error("connector down");
      }),
    ).rejects.toThrow("connector down");
    const [entry] = (await audit.read({ action: "act.executed" })).entries;
    expect(entry).toMatchObject({ outcome: "error", data: { error: "connector down" } });
    await expect(gate.execute(approval, send, async () => {})).rejects.toMatchObject({
      reason: "used",
    });
  });

  it("logs the approved params with secrets redacted, while hashing the real values", async () => {
    const { make, audit } = setup();
    const gate = await make();
    const action = {
      type: "account.login",
      target: "service:example",
      params: { user: "me", password: fakePassword },
    };
    const { approval } = await approved(gate, gate.claimInbox(), { action });
    const text = readFileSync(audit.file, "utf8");
    expect(text).not.toContain(fakePassword);
    await expect(
      gate.execute(
        approval,
        { ...action, params: { user: "me", password: "[redacted]" } },
        async () => {},
      ),
    ).rejects.toMatchObject({ reason: "mismatch" });
  });
});

describe("ApprovalGate bypass hunt", () => {
  // Every way a caller might try to run an act without a genuine, matching approval.
  async function hunt(
    forge: (genuine: Approval, other: Approval) => unknown,
    reason = "not_issued",
  ) {
    const { make, internalDir, audit } = setup();
    const gate = await make();
    const otherDir = path.join(internalDir, "..", "other", ".deskos");
    mkdirSync(otherDir, { recursive: true });
    const otherGate = await make("ws-2", otherDir);
    const { approval } = await approved(gate, gate.claimInbox());
    const { approval: other } = await approved(otherGate, otherGate.claimInbox());
    let ran = false;
    const error = await gate
      .execute(forge(approval, other) as Approval, send, async () => {
        ran = true;
      })
      .catch((e: unknown) => e);
    expect(ran).toBe(false);
    expect(error).toBeInstanceOf(ApprovalDeniedError);
    expect((error as ApprovalDeniedError).reason).toBe(reason);
    const denied = (await audit.read({ action: "act.denied" })).entries;
    expect(denied).toHaveLength(1);
    expect(denied[0]?.data).toMatchObject({ reason });
    // The genuine approval still works afterwards: forging does not burn it.
    await expect(gate.execute(approval, send, async () => "ok")).resolves.toBe("ok");
  }

  it.each<[string, (genuine: Approval, other: Approval) => unknown]>([
    [
      "a hand-made literal",
      (g) => ({
        kind: "approval",
        id: "x",
        pending_id: g.pending_id,
        workspace_id: "ws-1",
        payload_hash: g.payload_hash,
        action: send,
        requested_by: feature,
        approved_by: owner,
        approved_at: at(0),
        expires_at: at(10 ** 9),
      }),
    ],
    ["a spread copy", (g) => ({ ...g })],
    ["a JSON round trip", (g) => JSON.parse(JSON.stringify(g))],
    ["a structured clone", (g) => structuredClone(g)],
    ["an object inheriting from the genuine one", (g) => Object.create(g)],
    ["an approval from another workspace's gate", (_g, o) => o],
    [
      "another workspace's approval relabelled",
      (g, o) => ({ ...o, id: g.id, workspace_id: "ws-1" }),
    ],
    ["null", () => null],
    ["undefined", () => undefined],
    ["the approval id as a string", (g) => g.id],
    ["the payload hash", (g) => g.payload_hash],
  ])("refuses %s", async (_name, forge) => {
    await hunt(forge);
  });

  it("no feature can decide: the inbox is handed out once", async () => {
    const { make } = setup();
    const gate = await make();
    gate.claimInbox();
    expect(() => gate.claimInbox()).toThrow(/already claimed/);
  });

  it.each(["agent", "feature", "connector", "system"] as const)(
    "a %s actor cannot approve or reject",
    async (type) => {
      const { make } = setup();
      const gate = await make();
      const inbox = gate.claimInbox();
      const pending = await gate.submit(input());
      await expect(inbox.approve(pending.id, { by: { type, id: "x" } })).rejects.toThrow(
        /only a user/,
      );
      await expect(inbox.reject(pending.id, { by: { type, id: "x" } })).rejects.toThrow(
        /only a user/,
      );
      expect(inbox.list()).toHaveLength(1);
    },
  );

  it("the gate exposes no public method that decides or issues", () => {
    const names = Object.getOwnPropertyNames(ApprovalGate.prototype);
    for (const name of names) expect(name).not.toMatch(/approve|issue|grant|decide|reject/i);
  });
});

describe("ApprovalGate expiry and restarts", () => {
  it("expires a request on the sweep timer and tells the waiter", async () => {
    const { make, clock, internalDir, auditActions } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const pending = await gate.submit(input({ ttlMs: 1000 }));
    const waiting = gate.awaitDecision(pending.id);
    await clock.tick(SWEEP_INTERVAL_MS);
    const decision = await waiting;
    expect(decision).toMatchObject({
      kind: "rejection",
      reason: "expired",
      by: { type: "system" },
    });
    expect(existsSync(path.join(internalDir, "approvals", `${pending.id}.json`))).toBe(false);
    await expect(inbox.approve(pending.id, { by: owner })).rejects.toThrow(NotPendingError);
    expect(await auditActions()).toEqual(["approval.requested", "approval.expired"]);
  });

  it("approving a request that expired before the sweep resolves it as expired", async () => {
    const { make, clock } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const pending = await gate.submit(input({ ttlMs: 1000 }));
    const waiting = gate.awaitDecision(pending.id);
    clock.setTime(FAKE_CLOCK_EPOCH + 1000);
    await expect(inbox.approve(pending.id, { by: owner })).rejects.toThrow(NotPendingError);
    expect(await waiting).toMatchObject({ reason: "expired" });
    const p2 = await gate.submit(input({ ttlMs: 1000 }));
    clock.setTime(FAKE_CLOCK_EPOCH + 5000);
    await expect(inbox.reject(p2.id, { by: owner })).rejects.toThrow(NotPendingError);
    expect(await gate.awaitDecision(p2.id)).toMatchObject({ reason: "expired" });
  });

  it("forgets old decisions after the approval TTL", async () => {
    const { make, clock } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const pending = await gate.submit(input());
    await inbox.reject(pending.id, { by: owner });
    clock.advance(DEFAULT_APPROVAL_TTL_MS);
    await gate.sweep();
    await expect(gate.awaitDecision(pending.id)).rejects.toThrow(NotPendingError);
  });

  it("pending requests survive a restart; approvals do not", async () => {
    const { make } = setup();
    const g1 = await make();
    const inbox1 = g1.claimInbox();
    const waitingOne = await g1.submit(input({ title: "Waiting one" }));
    const { approval } = await approved(g1, inbox1);
    g1.close();

    const g2 = await make();
    const inbox2 = g2.claimInbox();
    expect(inbox2.list().map((p) => p.title)).toEqual(["Waiting one"]);
    const waiting = g2.awaitDecision(waitingOne.id);
    const fresh = await inbox2.approve(waitingOne.id, { by: owner });
    expect(await waiting).toBe(fresh);
    await expect(g2.execute(fresh, send, async () => "ok")).resolves.toBe("ok");
    // Approved before the restart, never used: gone. Fail closed.
    await expect(g2.execute(approval, send, async () => {})).rejects.toMatchObject({
      reason: "not_issued",
    });
  });

  it("skips corrupt records and records from another workspace, and audits them", async () => {
    const { make, internalDir, errors, audit } = setup();
    const dir = path.join(internalDir, "approvals");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "broken.json"), "{ nope");
    const g1 = await make();
    const keep = await g1.submit(input());
    const foreign = JSON.parse(readFileSync(path.join(dir, `${keep.id}.json`), "utf8"));
    writeFileSync(
      path.join(dir, "theirs.json"),
      JSON.stringify({ ...foreign, id: "theirs", workspace_id: "ws-2" }),
    );
    g1.close();

    const g2 = await make();
    expect(g2.list().map((p) => p.id)).toEqual([keep.id]);
    expect(errors.map((e) => e?.constructor)).toEqual([
      CorruptRecordError,
      CorruptRecordError,
      WorkspaceMismatchError,
    ]);
    const invalid = (await audit.read({ action: "approval.invalid-record" })).entries.map(
      (e) => e.target,
    );
    expect(invalid).toEqual(["broken", "broken", "theirs"]);
  });
});

describe("ApprovalGate when the audit log fails", () => {
  /** Makes audit writes for the named actions fail. */
  function breakAudit(audit: AuditLog, actions: string[]) {
    const real = audit.record.bind(audit);
    audit.record = async (entry) => {
      if (actions.includes(entry.action)) throw new Error(`disk full (${entry.action})`);
      return real(entry);
    };
  }

  it("a request that cannot be audited never reaches the inbox", async () => {
    const { make, audit, internalDir } = setup();
    const gate = await make();
    breakAudit(audit, ["approval.requested"]);
    await expect(gate.submit(input())).rejects.toThrow(/disk full/);
    expect(gate.list()).toEqual([]);
    expect(existsSync(path.join(internalDir, "approvals"))).toBe(false);
  });

  it("a decision that cannot be audited does not happen", async () => {
    const { make, audit } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const pending = await gate.submit(input());
    breakAudit(audit, ["approval.approved"]);
    await expect(inbox.approve(pending.id, { by: owner })).rejects.toThrow(/disk full/);
    expect(inbox.list().map((p) => p.id)).toEqual([pending.id]);
  });

  it("an act whose start cannot be audited does not run, and the approval is spent", async () => {
    const { make, audit } = setup();
    const gate = await make();
    const { approval } = await approved(gate, gate.claimInbox());
    breakAudit(audit, ["act.started"]);
    let ran = false;
    await expect(
      gate.execute(approval, send, async () => {
        ran = true;
      }),
    ).rejects.toThrow(/disk full/);
    expect(ran).toBe(false);
    await expect(gate.execute(approval, send, async () => {})).rejects.toMatchObject({
      reason: "used",
    });
  });

  it("an act that already ran returns its result even if the outcome entry fails, and reports it", async () => {
    const { make, audit, errors } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    breakAudit(audit, ["act.executed"]);
    const a1 = (await approved(gate, inbox)).approval;
    await expect(gate.execute(a1, send, async () => "done")).resolves.toBe("done");
    const a2 = (await approved(gate, inbox)).approval;
    await expect(
      gate.execute(a2, send, async () => {
        throw new Error("act failed");
      }),
    ).rejects.toThrow("act failed");
    expect(errors.map((e) => (e as Error).message)).toEqual([
      "disk full (act.executed)",
      "disk full (act.executed)",
    ]);
  });

  it("an expiry that cannot be audited is reported and retried on the next sweep", async () => {
    const { make, audit, clock, errors } = setup();
    const gate = await make();
    const pending = await gate.submit(input({ ttlMs: 1000 }));
    breakAudit(audit, ["approval.expired"]);
    clock.setTime(FAKE_CLOCK_EPOCH + 1000);
    await gate.sweep();
    expect(gate.list().map((p) => p.id)).toEqual([pending.id]);
    expect((errors[0] as Error).message).toBe("disk full (approval.expired)");
    audit.record = AuditLog.prototype.record.bind(audit);
    await gate.sweep();
    expect(gate.list()).toEqual([]);
  });

  it("lists requests made at the same instant in id order", async () => {
    const { make } = setup();
    const gate = await make();
    await gate.submit(input({ title: "first" }));
    await gate.submit(input({ title: "second" }));
    expect(gate.list().map((p) => p.title)).toEqual(["first", "second"]);
  });
});

describe("ApprovalGate edges", () => {
  it("works with no bus and no error reporter", async () => {
    const { internalDir, clock, audit } = setup();
    expect(() => new ApprovalGate({ internalDir, workspaceId: "", audit })).toThrow(/workspaceId/);
    const gate = new ApprovalGate({ internalDir, workspaceId: "ws-1", audit, clock });
    gates.push(gate);
    await gate.start();
    const real = audit.record.bind(audit);
    const { approval } = await approved(gate, gate.claimInbox());
    audit.record = async (e) => {
      if (e.action === "act.executed") throw new Error("disk full");
      return real(e);
    };
    await expect(gate.execute(approval, send, async () => "ok")).resolves.toBe("ok");
  });

  it("audits a non-Error thrown by an act", async () => {
    const { make, audit } = setup();
    const gate = await make();
    const { approval } = await approved(gate, gate.claimInbox());
    await expect(gate.execute(approval, send, () => Promise.reject("plain string"))).rejects.toBe(
      "plain string",
    );
    const [entry] = (await audit.read({ action: "act.executed" })).entries;
    expect(entry?.data).toMatchObject({ error: "plain string" });
  });

  it("a sweep racing a user decision on an expired request resolves it once", async () => {
    const { make, clock, auditActions, errors } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const pending = await gate.submit(input({ ttlMs: 1000 }));
    clock.setTime(FAKE_CLOCK_EPOCH + 2000);
    const [decided] = await Promise.allSettled([
      inbox.reject(pending.id, { by: owner }),
      gate.sweep(),
    ]);
    expect(decided.status).toBe("rejected");
    expect(errors).toEqual([]);
    expect((await auditActions()).filter((a) => a === "approval.expired")).toHaveLength(1);
  });

  it("a sweep keeps approvals that have not expired", async () => {
    const { make, clock } = setup();
    const gate = await make();
    const { approval } = await approved(gate, gate.claimInbox());
    clock.setTime(FAKE_CLOCK_EPOCH + DEFAULT_APPROVAL_TTL_MS - 1);
    await gate.sweep();
    await expect(gate.execute(approval, send, async () => "ok")).resolves.toBe("ok");
  });

  it("lists requests oldest first", async () => {
    const { make, clock } = setup();
    const gate = await make();
    for (const title of ["a", "b", "c"]) {
      await gate.submit(input({ title }));
      clock.advance(1000);
    }
    expect(gate.list().map((p) => p.title)).toEqual(["a", "b", "c"]);
  });
});

describe("ApprovalGate edges found by mutation testing", () => {
  it("every entry point refuses to run before start", async () => {
    const { internalDir, audit } = setup();
    const gate = new ApprovalGate({ internalDir, workspaceId: "ws-1", audit });
    expect(() => gate.awaitDecision("x")).toThrow(/start/);
    await expect(gate.cancel("x", feature)).rejects.toThrow(/start/);
    await expect(gate.execute({} as Approval, send, async () => 1)).rejects.toThrow(/start/);
    const inbox = gate.claimInbox();
    await expect(inbox.approve("x", { by: owner })).rejects.toThrow(/start/);
    await expect(inbox.reject("x", { by: owner })).rejects.toThrow(/start/);
  });

  it("a stored record that cannot be read for other reasons stops start", async () => {
    const { internalDir, audit } = setup();
    mkdirSync(path.join(internalDir, "approvals", "x.json"), { recursive: true });
    const gate = new ApprovalGate({ internalDir, workspaceId: "ws-1", audit });
    await expect(gate.start()).rejects.toThrow();
  });

  it("close stops the sweep timer", async () => {
    const { make, clock } = setup();
    const gate = await make();
    await gate.submit(input({ ttlMs: 1000 }));
    gate.close();
    await clock.tick(SWEEP_INTERVAL_MS * 2);
    expect(gate.list()).toHaveLength(1);
  });

  it("lists by creation time first, then id", async () => {
    const { internalDir, audit, clock } = setup();
    const ids = ["id-b", "id-a", "id-c"];
    const gate = new ApprovalGate({
      internalDir,
      workspaceId: "ws-1",
      audit,
      clock,
      newId: () => ids.shift() as string,
    });
    gates.push(gate);
    await gate.start();
    await gate.submit(input({ title: "first" }));
    await clock.tick(1000);
    await gate.submit(input({ title: "second" }));
    await gate.submit(input({ title: "third" }));
    expect(gate.list().map((p) => p.title)).toEqual(["first", "second", "third"]);
    expect(gate.list().map((p) => p.id)).toEqual(["id-b", "id-a", "id-c"]);
  });

  it("a fresh decision survives a sweep and is still returned to a late waiter", async () => {
    const { make, clock } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const { pending } = await approved(gate, inbox);
    await clock.tick(SWEEP_INTERVAL_MS);
    expect(await gate.awaitDecision(pending.id)).toMatchObject({ kind: "approval" });
  });

  it("rejecting exactly at the expiry instant counts as expired", async () => {
    const { make, clock } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    gate.close();
    const pending = await gate.submit(input({ ttlMs: 5000 }));
    clock.setTime(Date.parse(pending.expires_at));
    await expect(inbox.reject(pending.id, { by: owner })).rejects.toBeInstanceOf(NotPendingError);
    expect(await gate.awaitDecision(pending.id)).toMatchObject({ reason: "expired" });
  });

  it("decision audit entries reference the request and, for approvals, the approval", async () => {
    const { make, audit } = setup();
    const gate = await make();
    const inbox = gate.claimInbox();
    const { pending, approval } = await approved(gate, inbox);
    const second = await gate.submit(input());
    await inbox.reject(second.id, { by: owner, note: "later" });
    const [ok] = (await audit.read({ action: "approval.approved" })).entries;
    expect(ok?.refs).toEqual({ inputs: [pending.id], outputs: [approval.id] });
    expect(ok?.data).toMatchObject({ approval_id: approval.id });
    const [no] = (await audit.read({ action: "approval.rejected" })).entries;
    expect(no?.refs).toEqual({ inputs: [second.id] });
    expect(no?.data).toMatchObject({ note: "later" });
    expect(no?.data).not.toHaveProperty("approval_id");
    expect(no?.data).not.toHaveProperty("expires_at");
    const [req] = (await audit.read({ action: "approval.requested" })).entries;
    expect(req?.refs).toEqual({ outputs: [pending.id] });
  });

  it("denials record what was attempted, read defensively", async () => {
    const { make, audit } = setup();
    const gate = await make();
    const forged = { id: "forged-1" } as unknown as Approval;
    await expect(gate.execute(forged, send, async () => 1)).rejects.toBeInstanceOf(
      ApprovalDeniedError,
    );
    await expect(
      gate.execute(null as unknown as Approval, { type: 5, target: "" } as never, async () => 1),
    ).rejects.toBeInstanceOf(ApprovalDeniedError);
    const denied = (await audit.read({ action: "act.denied" })).entries;
    expect(denied[0]).toMatchObject({
      target: "chat:team-room",
      data: { reason: "not_issued", approval_id: "forged-1", type: "message.send" },
    });
    expect(denied[1]).not.toHaveProperty("target");
    expect(denied[1]?.data).toMatchObject({ approval_id: null, type: null });
  });

  it("action types and stored hashes are matched whole, not by prefix", async () => {
    const { make } = setup();
    const gate = await make();
    for (const type of ["message.send!", "message.", "message..send", "Message.send"]) {
      await expect(gate.submit(input({ action: { ...send, type } }))).rejects.toThrow();
    }
  });
});
