/**
 * M1-T10 / SPEC 10.3 item 3: two workspaces in one daemon never see each
 * other's data, through any layer. Also SPEC 3.3: a workspace with zero
 * company connectors is fully functional.
 */
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  type Approval,
  ApprovalDeniedError,
  CorruptSecretsError,
  definePack,
  NoteRepository,
  PackCatalog,
  panelPoint,
  VaultPathError,
  WorkspaceMismatchError,
  workItemSchema,
} from "@deskos/core";
import { FakeConnector, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Daemon } from "./daemon.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const garden = definePack({
  manifest: { id: "garden", version: "1.0.0", name: "Garden", optional: ["email"] },
  features: [
    {
      id: "beds",
      register(ctx) {
        ctx.contribute(panelPoint, "beds", {
          title: `Beds for ${ctx.workspaceId}`,
          component: "core.text",
        });
      },
    },
    {
      id: "digest",
      needs: [{ connector: "email", capability: "read" }],
      register(ctx) {
        ctx.contribute(panelPoint, "digest", { title: "Mail digest", component: "core.text" });
      },
    },
  ],
});

async function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const configDir = path.join(t.dir, "config");
  mkdirSync(configDir, { recursive: true });
  const folders = { a: path.join(t.dir, "spaces", "job"), b: path.join(t.dir, "spaces", "side") };
  writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({
      workspaces: [
        { id: "job", name: "Day job", type: "employer", path: folders.a, packs: ["garden"] },
        // Zero connectors of any kind, company or otherwise.
        {
          id: "side",
          name: "Side project",
          type: "side-project",
          path: folders.b,
          packs: ["garden"],
        },
      ],
    }),
  );
  const errors: unknown[] = [];
  const daemon = await Daemon.start({
    configDir,
    keychain: new FakeKeychain(),
    catalog: new PackCatalog([garden]),
    port: 0,
    onError: (e) => errors.push(e),
  });
  cleanups.push(() => daemon.stop(0));
  const a = daemon.workspace("job");
  const b = daemon.workspace("side");
  if (!a || !b) throw new Error("workspaces did not open");
  return { daemon, a, b, folders, errors, t };
}

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON in assertions; the expectations check the shapes.
type Loose = any;

function api(daemon: Daemon, urlPath: string): Promise<{ status: number; json: Loose }> {
  return new Promise((resolve, reject) => {
    http
      .get(
        {
          host: "127.0.0.1",
          port: daemon.port,
          path: urlPath,
          headers: { authorization: `Bearer ${daemon.token}` },
        },
        (res) => {
          let body = "";
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(body) }));
        },
      )
      .on("error", reject);
  });
}

describe("workspace isolation", () => {
  it("notes and search stay in their own folder", async () => {
    const { a, b, folders } = await setup();
    const itemsA = new NoteRepository(a.vault, a.index, "work-item", workItemSchema);
    const itemsB = new NoteRepository(b.vault, b.index, "work-item", workItemSchema);
    const note = await itemsA.create({ title: "Fix the gate latch", status: "open" });
    await itemsB.create({ title: "Paint the shed", status: "open" });

    expect(a.index.search("latch").map((h) => h.note.path)).toEqual([note.path]);
    expect(b.index.search("latch")).toEqual([]);
    expect(itemsB.list().map((n) => n.note.title)).toEqual(["Paint the shed"]);
    const walked: string[] = [];
    for await (const p of b.vault.walk()) walked.push(p);
    expect(walked.some((p) => p.includes("latch"))).toBe(false);

    // The vault path guard refuses every route into the other workspace.
    const absolute = path.join(folders.a, note.path);
    await expect(b.vault.read(absolute)).rejects.toBeInstanceOf(VaultPathError);
    await expect(b.vault.read(`../job/${note.path}`)).rejects.toBeInstanceOf(VaultPathError);
    await expect(b.vault.read(".deskos/audit.jsonl")).rejects.toBeInstanceOf(VaultPathError);
  });

  it("jobs and schedules are per workspace, and copied records are refused", async () => {
    const { a, b, folders } = await setup();
    const job = await a.jobs.create({ title: "Tidy notes", instructions: "x", source: "test" });
    expect(await b.jobs.list()).toEqual([]);
    expect(await b.jobs.get(job.id)).toBeUndefined();
    // A record copied by hand into the other workspace's folder is refused.
    const jobsB = path.join(folders.b, ".deskos", "jobs");
    mkdirSync(jobsB, { recursive: true });
    copyFileSync(
      path.join(folders.a, ".deskos", "jobs", `${job.id}.json`),
      path.join(jobsB, `${job.id}.json`),
    );
    await expect(b.jobs.get(job.id)).rejects.toBeInstanceOf(WorkspaceMismatchError);

    a.scheduler.register({ kind: "tidy", payload: z.object({}), run: async () => {} });
    await a.scheduler.upsert({
      id: "nightly",
      kind: "tidy",
      payload: {},
      source: "test",
      trigger: { type: "daily", time: "02:00", timezone: "UTC" },
    });
    expect(a.scheduler.list().map((t) => t.id)).toEqual(["nightly"]);
    expect(b.scheduler.list()).toEqual([]);
  });

  it("approvals cannot be listed, decided, or executed across workspaces", async () => {
    const { daemon, a, b } = await setup();
    const pending = await a.approvals.submit({
      title: "Send summary",
      action: { type: "message.send", target: "chat:room" },
      requested_by: { type: "feature", id: "garden/beds" },
      source: "garden/beds",
    });
    expect(b.pending()).toEqual([]);
    expect((await api(daemon, "/api/workspaces/side/approvals")).json.pending).toEqual([]);
    await expect(b.approve(pending.id)).rejects.toThrow(/no pending action/);
    const approval: Approval = await a.approve(pending.id);
    let ran = false;
    await expect(
      b.approvals.execute(approval, approval.action, async () => {
        ran = true;
      }),
    ).rejects.toBeInstanceOf(ApprovalDeniedError);
    expect(ran).toBe(false);
  });

  it("audit logs are disjoint and forged foreign lines are not returned", async () => {
    const { a, b, folders } = await setup();
    await a.audit.record({
      actor: { type: "user", id: "owner" },
      action: "test.one",
      outcome: "ok",
    });
    const before = await b.audit.read();
    expect(before.entries.every((e) => e.workspace_id === "side")).toBe(true);
    expect(before.entries.some((e) => e.action === "test.one")).toBe(false);
    // Copy a line from one log into the other.
    const fileA = readdirSync(path.join(folders.a, ".deskos")).find((f) => f.startsWith("audit"));
    const fileB = readdirSync(path.join(folders.b, ".deskos")).find((f) => f.startsWith("audit"));
    if (!fileA || !fileB) throw new Error("no audit files");
    const { readFileSync } = await import("node:fs");
    const forged = readFileSync(path.join(folders.a, ".deskos", fileA), "utf8")
      .trim()
      .split("\n")
      .at(-1);
    appendFileSync(path.join(folders.b, ".deskos", fileB), `${forged}\n`);
    const after = await b.audit.read();
    expect(after.foreign).toBe(1);
    expect(after.entries.some((e) => e.action === "test.one")).toBe(false);
  });

  it("secrets use separate keys, and a copied secrets file does not open", async () => {
    const { a, b, folders } = await setup();
    const value = ["s3", "cr", "et-", "42"].join("");
    await a.secrets.set("connector/mail/token", value);
    expect(await b.secrets.get("connector/mail/token")).toBeNull();
    copyFileSync(
      path.join(folders.a, ".deskos", "secrets.json"),
      path.join(folders.b, ".deskos", "secrets.json"),
    );
    const err = await b.secrets.get("connector/mail/token").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CorruptSecretsError);
    expect(String(err)).not.toContain(value);
  });

  it("events, panels, packs, and connectors stay in their workspace", async () => {
    const { daemon, a, b } = await setup();
    const seen: string[] = [];
    daemon.bus.subscribe("approval.*", (e) => void seen.push(e.workspace_id), {
      workspaceId: "side",
    });
    await a.approvals.submit({
      title: "x",
      action: { type: "message.send", target: "chat:room" },
      requested_by: { type: "feature", id: "garden/beds" },
      source: "garden/beds",
    });
    expect(seen).toEqual([]);

    // Same pack in both workspaces, separate contexts and contributions.
    const panels = async (ws: string) =>
      (await api(daemon, `/api/workspaces/${ws}/panels`)).json.panels.map(
        (p: { value: { title: string } }) => p.value.title,
      );
    expect(await panels("job")).toEqual(["Beds for job"]);
    expect(await panels("side")).toEqual(["Beds for side"]);

    // A connector added to one workspace unlocks features there only.
    await a.connectors.add(new FakeConnector({ id: "mail", kind: "email" }));
    await a.settled();
    expect(await panels("job")).toEqual(["Beds for job", "Mail digest"]);
    expect(await panels("side")).toEqual(["Beds for side"]);
    expect(b.connectors.capabilities("email")).toEqual([]);
    await expect(b.connectors.read("mail", null)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("a workspace with zero connectors", () => {
  it("is fully functional", async () => {
    const { daemon, b, errors } = await setup();
    expect(b.connectors.list()).toEqual([]);
    // Pack features that need no connector load; ones that do are unavailable, not failed.
    expect(b.packs.status()[0]?.features).toEqual([
      { id: "beds", state: "active" },
      { id: "digest", state: "unavailable", reason: "needs email:read" },
    ]);
    // Notes and search.
    const items = new NoteRepository(b.vault, b.index, "work-item", workItemSchema);
    await items.create({ title: "Launch checklist", status: "open" });
    expect(b.index.search("launch")).toHaveLength(1);
    // Jobs.
    await b.jobs.create({ title: "Draft release notes", instructions: "x", source: "test" });
    expect(await b.jobs.list()).toHaveLength(1);
    // Approvals end to end, then the audit trail.
    const pending = await b.approvals.submit({
      title: "Publish notes",
      action: { type: "note.publish", target: "folder:Notes" },
      requested_by: { type: "feature", id: "garden/beds" },
      source: "garden/beds",
    });
    const approval = await b.approve(pending.id);
    expect(await b.approvals.execute(approval, approval.action, async () => "done")).toBe("done");
    const actions = (await api(daemon, "/api/workspaces/side/audit")).json.entries.map(
      (e: { action: string }) => e.action,
    );
    expect(actions).toEqual([
      "pack.enabled",
      "approval.requested",
      "approval.approved",
      "act.started",
      "act.executed",
    ]);
    // Scheduled work runs with no connector behind it. A past `once` runs right away.
    let ran = false;
    b.scheduler.register({
      kind: "tick",
      payload: z.object({}),
      run: async () => {
        ran = true;
      },
    });
    await b.scheduler.upsert({
      id: "t",
      kind: "tick",
      payload: {},
      source: "test",
      trigger: { type: "once", at: new Date(Date.now() - 1000).toISOString() },
    });
    for (let i = 0; i < 300 && !ran; i++) await new Promise((r) => setTimeout(r, 10));
    expect(ran).toBe(true);
    expect(errors).toEqual([]);
  });
});
