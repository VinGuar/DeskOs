import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { FAKE_CLOCK_EPOCH, FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLog, type AuditLogOptions, REDACTED, redactSecretKeys } from "./audit-log.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup(extra: Partial<AuditLogOptions> = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const internalDir = path.join(t.dir, ".deskos");
  const clock = new FakeClock();
  let n = 0;
  const make = (workspaceId = "ws-1") =>
    new AuditLog({ internalDir, workspaceId, clock, newId: () => `a-${++n}`, ...extra });
  return { internalDir, clock, make, log: make() };
}

const user = { type: "user", id: "owner" } as const;
const agent = { type: "agent", id: "worker-1" } as const;

// Assembled at runtime so secret scanners never see a literal.
const fakeSecret = ["sk", "live", "abc", "123", "xyz"].join("_");
const fakeBearer = `Bearer ${["ey", "J0", "ZXN", "0"].join("")}`;

describe("AuditLog", () => {
  it("appends entries with id, time, and workspace to .deskos/audit.jsonl", async () => {
    const { log, internalDir } = setup();
    const entry = await log.record({
      actor: user,
      action: "config.changed",
      outcome: "ok",
      target: "settings",
      refs: { inputs: ["settings.json"] },
    });
    expect(entry).toEqual({
      id: "a-1",
      at: new Date(FAKE_CLOCK_EPOCH).toISOString(),
      workspace_id: "ws-1",
      actor: user,
      action: "config.changed",
      outcome: "ok",
      target: "settings",
      refs: { inputs: ["settings.json"] },
    });
    expect(log.file).toBe(path.join(internalDir, "audit.jsonl"));
    const lines = readFileSync(log.file, "utf8").trim().split("\n");
    expect(lines.map((l) => JSON.parse(l))).toEqual([entry]);
    expect((await log.read()).entries).toEqual([entry]);
  });

  it("refuses bad action names, actor types, and outcomes", async () => {
    const { log } = setup();
    await expect(log.record({ actor: user, action: "Bad Name", outcome: "ok" })).rejects.toThrow();
    await expect(
      log.record({ actor: { type: "robot" as "user", id: "x" }, action: "a.b", outcome: "ok" }),
    ).rejects.toThrow();
    await expect(
      log.record({ actor: user, action: "a.b", outcome: "maybe" as "ok" }),
    ).rejects.toThrow();
  });

  it("redacts secret-looking keys before writing, keeping numbers and other fields", async () => {
    const { log } = setup();
    await log.record({
      actor: agent,
      action: "connector.called",
      outcome: "ok",
      data: {
        password: fakeSecret,
        Authorization: fakeBearer,
        nested: { api_key: fakeSecret, list: [{ "x-session-id": fakeSecret }, { fine: "kept" }] },
        credentials: { user: "me", pass: fakeSecret },
        max_tokens: 4000,
        token_count: 12,
        subject: "weekly notes",
      },
    });
    const text = readFileSync(log.file, "utf8");
    expect(text).not.toContain(fakeSecret);
    expect(text).not.toContain(fakeBearer);
    const [entry] = (await log.read()).entries;
    expect(entry?.data).toEqual({
      password: REDACTED,
      Authorization: REDACTED,
      nested: { api_key: REDACTED, list: [{ "x-session-id": REDACTED }, { fine: "kept" }] },
      credentials: REDACTED,
      max_tokens: 4000,
      token_count: 12,
      subject: "weekly notes",
    });
  });

  it("redactSecretKeys does not mutate its input", () => {
    const input = { secret: "s", keep: { a: 1 } };
    const out = redactSecretKeys(input);
    expect(input).toEqual({ secret: "s", keep: { a: 1 } });
    expect(out).toEqual({ secret: REDACTED, keep: { a: 1 } });
  });

  it("uses a custom redactor when given one", async () => {
    const { log } = setup({ redact: (d) => ({ ...d, body: "[gone]" }) });
    await log.record({ actor: user, action: "a.b", outcome: "info", data: { body: "text" } });
    expect((await log.read()).entries[0]?.data).toEqual({ body: "[gone]" });
  });

  it("filters by action, actor type, and time", async () => {
    const { log, clock } = setup();
    await log.record({ actor: user, action: "approval.approved", outcome: "info" });
    clock.advance(1000);
    await log.record({ actor: agent, action: "act.executed", outcome: "ok" });
    clock.advance(1000);
    await log.record({ actor: agent, action: "approval.requested", outcome: "info" });
    const actions = async (f: Parameters<AuditLog["read"]>[0]) =>
      (await log.read(f)).entries.map((e) => e.action);
    expect(await actions({ action: "approval.*" })).toEqual([
      "approval.approved",
      "approval.requested",
    ]);
    expect(await actions({ action: "act.executed" })).toEqual(["act.executed"]);
    expect(await actions({ actorType: "agent" })).toEqual(["act.executed", "approval.requested"]);
    const t1 = new Date(FAKE_CLOCK_EPOCH + 1000).toISOString();
    expect(await actions({ since: t1, until: t1 })).toEqual(["act.executed"]);
  });

  it("never returns entries from another workspace and skips torn lines", async () => {
    const { log, make } = setup();
    await log.record({ actor: user, action: "a.mine", outcome: "ok" });
    await make("ws-2").record({ actor: user, action: "a.theirs", outcome: "ok" });
    appendFileSync(log.file, '{"id":"torn');
    const result = await log.read();
    expect(result.entries.map((e) => e.action)).toEqual(["a.mine"]);
    expect(result.foreign).toBe(1);
    expect(result.skipped).toHaveLength(1);
  });

  it("rotates to a new segment each day", async () => {
    const { log, clock, internalDir } = setup();
    mkdirSync(internalDir, { recursive: true });
    await log.record({ actor: user, action: "day.one", outcome: "ok" });
    clock.advance(86_400_000);
    await log.record({ actor: user, action: "day.two", outcome: "ok" });
    const segments = readdirSync(internalDir).filter((n) => n.startsWith("audit."));
    expect(segments).toHaveLength(2);
    expect((await log.read()).entries.map((e) => e.action)).toEqual(["day.one", "day.two"]);
  });

  it("requires a workspace id", () => {
    expect(() => new AuditLog({ internalDir: "x", workspaceId: "" })).toThrow(/workspaceId/);
  });
});
