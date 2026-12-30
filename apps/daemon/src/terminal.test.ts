/** M5-T01 part 3a: terminal history is off unless the config turns it on, and goes when it is off again. */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  contextProviderPoint,
  EventBus,
  gatherContext,
  PackCatalog,
  workItemSchema,
} from "@deskos/core";
import { swePack } from "@deskos/pack-swe";
import { FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, expect, it } from "vitest";
import { WorkspaceRuntime, workspaceConfigSchema } from "./workspace-runtime.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

it("keeps commands only while the owner has it on", async () => {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const folder = path.join(t.dir, "garden");
  const keychain = new FakeKeychain();
  const open = async (terminal?: { capture?: boolean; keep_days?: number }) => {
    const runtime = await WorkspaceRuntime.open({
      config: {
        id: "garden",
        name: "Garden",
        type: "personal",
        path: folder,
        packs: ["swe"],
        ...(terminal ? { terminal } : {}),
      },
      catalog: new PackCatalog([swePack]),
      keychain,
      bus: new EventBus(),
    });
    cleanups.push(() => runtime.close(0));
    return runtime;
  };
  const provider = (r: WorkspaceRuntime) =>
    r.packs.contribution(contextProviderPoint, "swe.terminal");

  const off = await open();
  expect(off.terminal).toBeNull();
  expect(provider(off)).toBeUndefined();
  await off.close(0);

  const on = await open({ capture: true, keep_days: 2 });
  const secret = "Hu7".repeat(3);
  await on.terminal?.add({
    command: `tool --password ${secret}`,
    cwd: folder,
    exitCode: 1,
    output: `refused ${secret}`,
  });
  const item = workItemSchema.parse({
    id: "w1",
    type: "work-item",
    title: "Pond",
    status: "in_progress",
    created_at: "2026-12-30T09:00:00Z",
    updated_at: "2026-12-30T09:00:00Z",
  });
  const own = provider(on);
  if (!own) throw new Error("no provider");
  const { facts, failed } = await gatherContext({
    providers: [{ id: own.id, provider: own.value }],
    subject: { id: "w1", title: "Pond", status: item.status, path: "Work/w1.md", item, body: "" },
    signal: new AbortController().signal,
  });
  expect(failed).toEqual([]);
  expect(facts).toMatchObject([
    {
      provider: "swe.terminal",
      label: "Last command here",
      value: "tool --password [redacted] (failed with code 1)\nrefused [redacted]",
    },
  ]);
  await on.close(0);
  const dir = path.join(folder, ".deskos", "terminal");
  expect(readdirSync(dir)).toHaveLength(1);

  const again = await open({ capture: false });
  expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  const { entries } = await again.audit.read();
  expect(entries).toContainEqual(
    expect.objectContaining({ action: "terminal.forgotten", data: { commands: 1 } }),
  );
});

it("refuses settings that make no sense", () => {
  const config = { id: "a", name: "A", type: "personal", path: "/a" };
  const ok = (terminal: unknown) =>
    workspaceConfigSchema.safeParse({ ...config, terminal }).success;
  expect(ok({ capture: true, keep_days: 30 })).toBe(true);
  expect(ok({ keep_days: 31 })).toBe(false);
  expect(ok({ capture: "yes" })).toBe(false);
  expect(ok({ record: true })).toBe(false);
});
