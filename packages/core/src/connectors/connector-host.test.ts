import path from "node:path";
import { FakeClock, FakeConnector, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { type Approval, ApprovalDeniedError, ApprovalGate } from "../approvals/approval-gate.ts";
import { AuditLog } from "../audit/audit-log.ts";
import { SecretStore } from "../secrets/secret-store.ts";
import { ConnectorFailure, type RawItem } from "./connector.ts";
import { ConnectorError, ConnectorHost } from "./connector-host.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const owner = { type: "user", id: "owner" } as const;
const feature = { type: "feature", id: "inbox/triage" } as const;

const items: RawItem[] = Array.from({ length: 5 }, (_, i) => ({
  source_id: `m${i}`,
  kind: "message",
  data: { body: `untrusted body ${i}` },
}));

async function setup(workspaceId = "ws-1") {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const internalDir = path.join(t.dir, ".deskos");
  const clock = new FakeClock();
  const audit = new AuditLog({ internalDir, workspaceId, clock });
  const approvals = new ApprovalGate({ internalDir, workspaceId, audit, clock });
  await approvals.start();
  cleanups.push(() => approvals.close());
  const inbox = approvals.claimInbox();
  const keychain = new FakeKeychain();
  const secrets = new SecretStore({ internalDir, workspaceId, keychain });
  const errors: unknown[] = [];
  let changes = 0;
  const host = new ConnectorHost({
    workspaceId,
    audit,
    approvals,
    secrets,
    clock,
    onChange: () => void changes++,
    onError: (e) => errors.push(e),
  });
  const mail = new FakeConnector({ id: "mail", kind: "email", items, pageSize: 2 });
  const entries = async (filter?: string) =>
    (await audit.read(filter ? { action: filter } : {})).entries;
  return {
    host,
    audit,
    approvals,
    inbox,
    secrets,
    keychain,
    clock,
    errors,
    mail,
    entries,
    changes: () => changes,
  };
}

/** Request, approve, and return an approval for an act on a connector. */
async function approve(
  s: Awaited<ReturnType<typeof setup>>,
  connectorId: string,
  req: { type: string; target: string; params?: Record<string, unknown> },
): Promise<Approval> {
  const pending = await s.approvals.submit({
    title: "Send",
    action: s.host.actionSpec(connectorId, req),
    requested_by: feature,
    source: "inbox/triage",
  });
  return s.inbox.approve(pending.id, { by: owner });
}

describe("ConnectorHost read", () => {
  it("pages through items with cursors and audits counts, never content", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    const first = await s.host.read("mail", null, { by: feature });
    expect(first.items.map((i) => i.source_id)).toEqual(["m0", "m1"]);
    expect(first).toMatchObject({ next: "2", more: true });
    const second = await s.host.read("mail", first.next);
    expect(second.items.map((i) => i.source_id)).toEqual(["m2", "m3"]);
    // Re-reading from the same cursor gives the same page: idempotent.
    expect((await s.host.read("mail", first.next)).items).toEqual(second.items);

    const reads = await s.entries("connector.read");
    expect(reads[0]).toMatchObject({
      actor: feature,
      outcome: "ok",
      target: "mail",
      refs: { outputs: ["m0", "m1"] },
      data: { cursor: null, next: "2", count: 2, more: true },
    });
    const all = JSON.stringify(await s.entries());
    expect(all).not.toContain("untrusted body");
    expect(s.host.get("mail")?.health.status).toBe("ok");
  });

  it("refuses read when turned off or not implemented", async () => {
    const s = await setup();
    await s.host.add(s.mail, { capabilities: ["draft"] });
    await expect(s.host.read("mail", null)).rejects.toMatchObject({ code: "disabled" });
    const writeOnly = new FakeConnector({ id: "out", kind: "chat", capabilities: ["draft"] });
    await s.host.add(writeOnly);
    await expect(s.host.read("out", null)).rejects.toMatchObject({ code: "not_supported" });
    await s.host.configure("mail", { enabled: false });
    await expect(s.host.read("mail", null)).rejects.toMatchObject({ code: "disabled" });
    await expect(s.host.read("nope", null)).rejects.toMatchObject({ code: "not_found" });
    expect(s.mail.calls).toEqual([]);
  });

  it("maps failures to health and audits them", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    s.mail.failNext("read", "rate_limited");
    await expect(s.host.read("mail", null)).rejects.toMatchObject({
      name: "ConnectorFailure",
      status: "rate_limited",
    });
    expect(s.host.get("mail")?.health).toMatchObject({
      status: "rate_limited",
      retry_after_ms: 30_000,
    });
    s.mail.failNext("read", "error");
    await expect(s.host.read("mail", null)).rejects.toThrow("source is down");
    expect(s.host.get("mail")?.health.status).toBe("error");
    await s.host.read("mail", null);
    expect(s.host.get("mail")?.health.status).toBe("ok");
    const outcomes = (await s.entries("connector.read")).map((e) => e.outcome);
    expect(outcomes).toEqual(["error", "error", "ok"]);
  });

  it("a malformed page is an error state, not a crash", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    s.mail.failNext("read", "malformed");
    await expect(s.host.read("mail", null)).rejects.toMatchObject({ code: "malformed" });
    expect(s.host.get("mail")?.health).toMatchObject({
      status: "error",
      message: "malformed response from source",
    });
  });

  it("a call that hangs times out on the clock and aborts the connector", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    s.mail.failNext("read", "hang");
    const reading = s.host.read("mail", null);
    const settled = reading.catch((e: unknown) => e);
    await s.clock.tick(60_000);
    expect(await settled).toMatchObject({ code: "timeout" });
    expect(s.host.get("mail")?.health.status).toBe("error");
  });

  it("an unauthorized connector drops its capabilities and reports a change", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    const before = s.changes();
    expect(s.host.capabilities("email")).toEqual(["read", "draft"]);
    s.mail.failNext("read", "unauthorized");
    await expect(s.host.read("mail", null)).rejects.toThrow("token expired");
    expect(s.host.capabilities("email")).toEqual([]);
    expect(s.changes()).toBe(before + 1);
    // Still refused while unauthorized? No: read is attempted so a fixed token recovers.
    await s.host.read("mail", null);
    expect(s.host.capabilities("email")).toEqual(["read", "draft"]);
    expect(s.changes()).toBe(before + 2);
  });

  it("health checks update state and tolerate bad reports", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    expect(s.host.get("mail")?.health).toEqual({ status: "unknown", checked_at: null });
    s.mail.healthReport = { status: "degraded", message: "slow" };
    expect(await s.host.checkHealth("mail")).toMatchObject({ status: "degraded", message: "slow" });
    s.mail.healthReport = { status: "fine" } as never;
    expect((await s.host.checkHealth("mail")).status).toBe("error");
    s.mail.failNext("health", "unauthorized");
    expect((await s.host.checkHealth("mail")).status).toBe("unauthorized");
  });
});

describe("ConnectorHost draft", () => {
  it("creates drafts, audits by reference, and never acts", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    const draft = await s.host.draft(
      "mail",
      { type: "email.reply", target: "thread-9", params: { body: "Thanks" } },
      { by: feature },
    );
    expect(draft).toMatchObject({ id: "draft-1", preview: "email.reply to thread-9" });
    expect(s.mail.performed).toEqual([]);
    const [entry] = await s.entries("connector.draft");
    expect(entry).toMatchObject({
      actor: feature,
      outcome: "ok",
      target: "mail:thread-9",
      refs: { outputs: ["draft-1"] },
      data: { type: "email.reply" },
    });
    expect(JSON.stringify(entry)).not.toContain("Thanks");
  });

  it("refuses when drafts are off and audits draft failures", async () => {
    const s = await setup();
    await s.host.add(s.mail, { capabilities: ["read"] });
    await expect(
      s.host.draft("mail", { type: "email.reply", target: "t", params: {} }),
    ).rejects.toMatchObject({ code: "disabled" });
    await s.host.configure("mail", {});
    s.mail.failNext("draft", "malformed");
    await expect(
      s.host.draft("mail", { type: "email.reply", target: "t", params: {} }),
    ).rejects.toMatchObject({ code: "malformed" });
    s.mail.failNext("draft", "error");
    await expect(
      s.host.draft("mail", { type: "email.reply", target: "t", params: {} }),
    ).rejects.toThrow("source is down");
    expect((await s.entries("connector.draft")).map((e) => e.outcome)).toEqual(["error", "error"]);
  });
});

describe("ConnectorHost act", () => {
  const send = { type: "email.send", target: "thread-9", params: { body: "Shipped" } };

  it("runs an approved act once when act and the type are enabled", async () => {
    const s = await setup();
    await s.host.add(s.mail, { capabilities: ["read", "draft", "act"], act_types: ["email.send"] });
    expect(s.host.capabilities("email")).toEqual(["read", "draft", "act"]);
    const approval = await approve(s, "mail", send);
    expect(await s.host.act(approval)).toEqual({ ref: "mail-act-1" });
    expect(s.mail.performed).toEqual([
      {
        req: { type: "email.send", target: "thread-9", params: { body: "Shipped" } },
        approvalId: approval.id,
      },
    ]);
    await expect(s.host.act(approval)).rejects.toMatchObject({ reason: "used" });
    expect(s.mail.performed).toHaveLength(1);
    const actions = (await s.entries()).map((e) => e.action);
    expect(actions).toContain("act.executed");
  });

  it("act is off by default, even with an approval", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    expect(s.host.capabilities("email")).toEqual(["read", "draft"]);
    const approval = await approve(s, "mail", send);
    await expect(s.host.act(approval)).rejects.toMatchObject({ reason: "not_enabled" });
    // Enabling act without listing the type still denies.
    await s.host.configure("mail", { capabilities: ["read", "draft", "act"] });
    expect(s.host.capabilities("email")).toEqual(["read", "draft"]);
    await expect(s.host.act(approval)).rejects.toMatchObject({ reason: "not_enabled" });
    await s.host.configure("mail", {
      capabilities: ["read", "draft", "act"],
      act_types: ["email.archive"],
    });
    await expect(s.host.act(approval)).rejects.toMatchObject({ reason: "not_enabled" });
    expect(s.mail.performed).toEqual([]);
    const denied = await s.entries("act.denied");
    expect(denied.map((e) => e.data?.reason)).toEqual([
      "act_not_enabled",
      "act_not_enabled",
      "type_not_enabled",
    ]);
  });

  it("bypass hunt: nothing reaches the connector without a real, matching approval", async () => {
    const s = await setup();
    await s.host.add(s.mail, { capabilities: ["read", "draft", "act"], act_types: ["email.send"] });
    const real = await approve(s, "mail", send);
    const attempts: unknown[] = [
      null,
      undefined,
      {},
      { action: null },
      // A hand-made literal shaped like an approval.
      { ...real },
      Object.freeze({ ...real, id: "forged" }),
      // A structural copy of the real one.
      structuredClone(real),
    ];
    for (const attempt of attempts) {
      await expect(s.host.act(attempt as Approval)).rejects.toBeInstanceOf(ApprovalDeniedError);
    }
    // Retargeting to another connector: same type, different target prefix.
    const other = new FakeConnector({ id: "mail2", kind: "email" });
    await s.host.add(other, { capabilities: ["act"], act_types: ["email.send"] });
    const retargeted = { ...real, action: { ...real.action, target: "mail2:thread-9" } };
    await expect(s.host.act(retargeted as Approval)).rejects.toBeInstanceOf(ApprovalDeniedError);
    expect(s.mail.performed).toEqual([]);
    expect(other.performed).toEqual([]);
    expect(s.mail.calls.filter((c) => c.op === "act")).toEqual([]);
    // Every attempt left a denial in the audit log.
    expect((await s.entries("act.denied")).length).toBe(attempts.length + 1);
    // The real approval still works afterwards.
    expect(await s.host.act(real)).toEqual({ ref: "mail-act-1" });
  });

  it("the kill switch blocks acts", async () => {
    const s = await setup();
    await s.host.add(s.mail, { capabilities: ["act"], act_types: ["email.send"] });
    const approval = await approve(s, "mail", send);
    s.approvals.pause();
    await expect(s.host.act(approval)).rejects.toMatchObject({ reason: "paused" });
    expect(s.mail.performed).toEqual([]);
    s.approvals.resume();
    await s.host.act(approval);
    expect(s.mail.performed).toHaveLength(1);
  });

  it("a failing act spends the approval and updates health", async () => {
    const s = await setup();
    await s.host.add(s.mail, { capabilities: ["act"], act_types: ["email.send"] });
    const approval = await approve(s, "mail", send);
    s.mail.failNext("act", "unauthorized");
    await expect(s.host.act(approval)).rejects.toThrow("token expired");
    expect(s.host.get("mail")?.health.status).toBe("unauthorized");
    // While unauthorized the host refuses before the gate.
    await expect(s.host.act(approval)).rejects.toMatchObject({ reason: "not_enabled" });
    // Once healthy again, the approval is still spent.
    await s.host.checkHealth("mail");
    await expect(s.host.act(approval)).rejects.toMatchObject({ reason: "used" });
    const executed = await s.entries("act.executed");
    expect(executed.map((e) => e.outcome)).toEqual(["error"]);
  });

  it("a malformed act result is an error after the act ran", async () => {
    const s = await setup();
    await s.host.add(s.mail, { capabilities: ["act"], act_types: ["email.send"] });
    const approval = await approve(s, "mail", send);
    s.mail.failNext("act", "malformed");
    await expect(s.host.act(approval)).rejects.toMatchObject({ code: "malformed" });
  });

  it("without a gate every act is denied", async () => {
    const s = await setup();
    const bare = new ConnectorHost({ workspaceId: "ws-1", audit: s.audit, clock: s.clock });
    await bare.add(s.mail, { capabilities: ["act"], act_types: ["email.send"] });
    await s.host.add(new FakeConnector({ id: "mail", kind: "email" }), {
      capabilities: ["act"],
      act_types: ["email.send"],
    });
    const approval = await approve(s, "mail", send);
    await expect(bare.act(approval)).rejects.toBeInstanceOf(ApprovalDeniedError);
    expect(s.mail.performed).toEqual([]);
  });

  it("actionSpec prefixes the connector id and requires a known connector", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    expect(s.host.actionSpec("mail", { type: "email.send", target: "t" })).toEqual({
      type: "email.send",
      target: "mail:t",
      params: {},
    });
    expect(() => s.host.actionSpec("nope", { type: "x", target: "t" })).toThrow(ConnectorError);
  });
});

describe("ConnectorFailure.is", () => {
  it("recognizes failures from another copy of the module, and nothing else", () => {
    expect(ConnectorFailure.is(new ConnectorFailure("error", "x"))).toBe(true);
    // What a second bundled copy of core would produce: same brand, different class.
    const foreign = Object.assign(new Error("y"), { status: "unauthorized" });
    Object.defineProperty(foreign, Symbol.for("deskos.ConnectorFailure"), { value: true });
    expect(ConnectorFailure.is(foreign)).toBe(true);
    expect(ConnectorFailure.is(new Error("z"))).toBe(false);
    expect(ConnectorFailure.is({ name: "ConnectorFailure", status: "error" })).toBe(false);
    expect(ConnectorFailure.is(null)).toBe(false);
    expect(ConnectorFailure.is("ConnectorFailure")).toBe(false);
  });
});

describe("ConnectorHost lifecycle", () => {
  it("add, configure, and remove are audited config changes", async () => {
    const s = await setup();
    await s.host.add(s.mail, {}, { by: owner });
    await expect(s.host.add(s.mail)).rejects.toThrow(/already/);
    await s.host.configure("mail", { capabilities: ["read"] }, { by: owner });
    expect(s.host.get("mail")?.effective).toEqual(["read"]);
    expect(await s.host.remove("mail", { by: owner })).toBe(true);
    expect(await s.host.remove("mail")).toBe(false);
    expect(s.host.list()).toEqual([]);
    const actions = (await s.entries("connector.*")).map((e) => [e.action, e.actor.type]);
    expect(actions).toEqual([
      ["connector.added", "user"],
      ["connector.configured", "user"],
      ["connector.removed", "user"],
    ]);
  });

  it("disconnect with wipeSecrets deletes only that connector's secrets", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    await s.secrets.set("connector/mail/token", "a");
    await s.secrets.set("connector/mail/refresh", "b");
    await s.secrets.set("connector/mailbox/token", "c");
    await s.host.remove("mail", { wipeSecrets: true });
    expect(await s.secrets.names()).toEqual(["connector/mailbox/token"]);
    const [entry] = await s.entries("connector.removed");
    expect(entry?.data).toEqual({ wiped_secrets: 2 });
  });

  it("validates connectors and config", async () => {
    const s = await setup();
    await expect(s.host.add(new FakeConnector({ id: "Bad:Id", kind: "email" }))).rejects.toThrow(
      /connector id/,
    );
    await expect(s.host.add(new FakeConnector({ id: "x", kind: "Email" }))).rejects.toThrow();
    await expect(
      s.host.add(new FakeConnector({ id: "x", kind: "email", provider: "" })),
    ).rejects.toThrow(/provider/);
    const noDraft = new FakeConnector({ id: "x", kind: "email" });
    (noDraft as { draft?: unknown }).draft = undefined;
    await expect(s.host.add(noDraft)).rejects.toThrow(/draft/);
    const noAct = new FakeConnector({ id: "y", kind: "email" });
    (noAct as { act?: unknown }).act = undefined;
    await expect(s.host.add(noAct)).rejects.toThrow(/act/);
    await expect(s.host.add(s.mail, { capabilities: ["send" as never] })).rejects.toThrow();
  });

  it("capabilities are per kind and per workspace", async () => {
    const one = await setup("ws-1");
    const two = await setup("ws-2");
    await one.host.add(one.mail);
    await one.host.add(new FakeConnector({ id: "cal", kind: "calendar", capabilities: ["read"] }));
    expect(one.host.capabilities("calendar")).toEqual(["read"]);
    expect(one.host.capabilities("chat")).toEqual([]);
    expect(two.host.capabilities("email")).toEqual([]);
    await expect(two.host.read("mail", null)).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses parts from another workspace and bad timeouts", async () => {
    const s = await setup();
    expect(() => new ConnectorHost({ workspaceId: "ws-2", audit: s.audit })).toThrow(/audit/);
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const audit2 = new AuditLog({ internalDir: t.dir, workspaceId: "ws-2" });
    expect(
      () => new ConnectorHost({ workspaceId: "ws-2", audit: audit2, approvals: s.approvals }),
    ).toThrow(/approval gate/);
    expect(
      () => new ConnectorHost({ workspaceId: "ws-2", audit: audit2, secrets: s.secrets }),
    ).toThrow(/secret store/);
    expect(() => new ConnectorHost({ workspaceId: "", audit: audit2 })).toThrow();
    expect(
      () => new ConnectorHost({ workspaceId: "ws-2", audit: audit2, callTimeoutMs: 0 }),
    ).toThrow(/callTimeoutMs/);
    const bare = new ConnectorHost({ workspaceId: "ws-2", audit: audit2 });
    await bare.add(new FakeConnector({ id: "m", kind: "email" }));
    await expect(bare.remove("m", { wipeSecrets: true })).rejects.toThrow(/secret store/);
  });

  it("an onChange that throws is reported, not raised", async () => {
    const s = await setup();
    const errors: unknown[] = [];
    const host = new ConnectorHost({
      workspaceId: "ws-1",
      audit: s.audit,
      onChange: () => {
        throw new Error("listener broke");
      },
      onError: (e) => errors.push(e),
    });
    await host.add(s.mail);
    expect(errors).toEqual([expect.objectContaining({ message: "listener broke" })]);
  });
});

describe("ConnectorHost edges found by mutation testing", () => {
  const send = { type: "email.send", target: "thread-9", params: { body: "Shipped" } };

  it("disconnect keeps secrets unless asked to wipe them", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    await s.secrets.set("connector/mail/token", "a");
    await s.host.remove("mail");
    expect(await s.secrets.names()).toEqual(["connector/mail/token"]);
  });

  it("reports changes on configure and remove, and not when nothing effective changed", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    const afterAdd = s.changes();
    await s.host.checkHealth("mail");
    await s.host.checkHealth("mail");
    expect(s.changes()).toBe(afterAdd);
    await s.host.configure("mail", { capabilities: ["read"] });
    expect(s.changes()).toBe(afterAdd + 1);
    await s.host.remove("mail");
    expect(s.changes()).toBe(afterAdd + 2);
  });

  it("lists connectors with what they implement and what is in effect", async () => {
    const s = await setup();
    await s.host.add(s.mail, { capabilities: ["read"] });
    expect(s.host.list()).toEqual([
      expect.objectContaining({
        id: "mail",
        kind: "email",
        provider: "fake",
        implemented: ["read", "draft", "act"],
        effective: ["read"],
      }),
    ]);
  });

  it("act targets without a connector prefix, or with an empty one, are refused", async () => {
    const s = await setup();
    await s.host.add(s.mail, { capabilities: ["act"], act_types: ["email.send"] });
    const real = await approve(s, "mail", send);
    for (const target of ["thread-9", ":thread-9", "nope:thread-9"]) {
      const forged = { ...real, action: { ...real.action, target } } as Approval;
      await expect(s.host.act(forged)).rejects.toMatchObject({ reason: "not_issued" });
    }
    const noParams = { ...real, action: { type: "email.send", target: "mail:thread-9" } };
    await expect(s.host.act(noParams as Approval)).rejects.toMatchObject({ reason: "not_issued" });
    const nullParams = { ...real, action: { ...real.action, params: null } };
    await expect(s.host.act(nullParams as unknown as Approval)).rejects.toMatchObject({
      reason: "not_issued",
    });
    expect(s.mail.performed).toEqual([]);
    const denied = await s.entries("act.denied");
    expect(denied.map((e) => e.data?.reason)).toEqual([
      "unknown_connector",
      "unknown_connector",
      "unknown_connector",
      "not_issued",
      "not_issued",
    ]);
    expect(denied[0]?.data?.type).toBe("email.send");
    expect(denied[3]?.data?.type).toBeNull();
  });

  it("a plain error from a connector becomes a ConnectorError, with the message in the audit", async () => {
    const s = await setup();
    const broken = new FakeConnector({ id: "mail", kind: "email" });
    broken.fetchSince = async () => {
      throw new Error("socket hang up");
    };
    await s.host.add(broken);
    await expect(s.host.read("mail", null)).rejects.toMatchObject({
      name: "ConnectorError",
      code: "failed",
    });
    const [entry] = await s.entries("connector.read");
    expect(entry?.data).toMatchObject({ error: "socket hang up" });
    expect(s.host.get("mail")?.health).toMatchObject({
      status: "error",
      message: "socket hang up",
    });
  });

  it("timeouts say so in health, and a finished call leaves no timer behind", async () => {
    const s = await setup();
    await s.host.add(s.mail);
    await s.host.read("mail", null);
    await s.clock.tick(120_000);
    expect(s.host.get("mail")?.health.status).toBe("ok");
    s.mail.failNext("read", "hang");
    const reading = s.host.read("mail", null).catch((e: unknown) => e);
    await s.clock.tick(60_000);
    await reading;
    expect(s.host.get("mail")?.health.message).toMatch(/took longer than 60000 ms/);
  });

  it("long failure messages are cut to 500 characters and retry hints kept", async () => {
    const s = await setup();
    const noisy = new FakeConnector({ id: "mail", kind: "email" });
    noisy.fetchSince = async () => {
      throw new ConnectorFailure("error", "x".repeat(2000));
    };
    await s.host.add(noisy);
    await s.host.read("mail", null).catch(() => {});
    expect(s.host.get("mail")?.health.message).toHaveLength(500);
    expect(s.host.get("mail")?.health).not.toHaveProperty("retry_after_ms");
  });

  it("drafts with no id at the source carry no output reference", async () => {
    const s = await setup();
    const local = new FakeConnector({ id: "mail", kind: "email" });
    local.draft = async (req) => ({ type: req.type, target: req.target, preview: "p", params: {} });
    await s.host.add(local);
    await s.host.draft("mail", { type: "email.reply", target: "t", params: {} });
    const [entry] = await s.entries("connector.draft");
    expect(entry).not.toHaveProperty("refs");
  });
});
