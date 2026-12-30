/** M5-T02 part 1b: the workspace runtime keeps a snapshot note per work item by itself. */
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type ContextProvider,
  type ContextSnapshot,
  contextProviderPoint,
  definePack,
  EventBus,
  PackCatalog,
} from "@deskos/core";
import { FakeClock, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, expect, it } from "vitest";
import {
  OWNER,
  SCRATCH_PROVIDER_ID,
  WorkspaceRuntime,
  workspaceConfigSchema,
} from "./workspace-runtime.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const WAIT = { timeout: 15_000 };

const weather: ContextProvider = {
  label: "Weather",
  collect: async () => [{ label: "Weather", value: "dry" }],
};
const pack = definePack({
  manifest: { id: "garden", name: "Garden", version: "1.0.0" },
  features: [
    {
      id: "weather",
      register: (ctx) => ctx.contribute(contextProviderPoint, "weather", weather),
    },
  ],
});

function setup(clock?: FakeClock) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const keychain = new FakeKeychain();
  const errors: string[] = [];
  const open = async (id: string, packs: string[] = []) => {
    const folder = path.join(t.dir, id);
    const w = await WorkspaceRuntime.open({
      config: {
        id,
        name: id,
        type: "personal",
        path: folder,
        packs,
        context: { update_within_seconds: 20 },
        connectors: [{ id: "mail", kind: "email", provider: "paste" }],
      },
      catalog: new PackCatalog([pack]),
      keychain,
      bus: new EventBus(),
      // No agent starts: a job stays in the queue.
      paused: true,
      onError: (err) => errors.push(String(err)),
      ...(clock ? { clock } : {}),
    });
    let closed = false;
    const close = async () => {
      if (!closed) await w.close(0);
      closed = true;
    };
    cleanups.push(close);
    /** As an editor outside DeskOS would. */
    const write = (name: string, title: string, noteId: string, body = "") => {
      mkdirSync(path.join(folder, "Work"), { recursive: true });
      const at = "2026-12-30T09:00:00Z";
      writeFileSync(
        path.join(folder, "Work", name),
        `---\nid: ${noteId}\ntype: work-item\ntitle: ${title}\ncreated_at: ${at}\nupdated_at: ${at}\n---\n${body}\n`,
      );
    };
    /** What the snapshot on disk says, or null when there is none. */
    const facts = async (noteId: string) => {
      for (const { path: at } of w.index.list({ type: "context-snapshot" })) {
        const read = await w.vault.read(at).catch(() => null);
        if (read?.status !== "entity") continue;
        const note = read.frontmatter as ContextSnapshot;
        if (note.work_item === noteId) return note.facts.map((f) => `${f.provider}: ${f.value}`);
      }
      return null;
    };
    return { w, folder, close, write, facts };
  };
  return { open, errors };
}

it("follows notes edited by hand, jobs, and what connectors bring in", async () => {
  const s = setup();
  const { w, folder, write, facts } = await s.open("one");
  const two = await s.open("two");
  two.write("Pond.md", "Repair the pond pump", "w1");

  await w.jobQueue.create(
    {
      title: "Order parts",
      instructions: "For [[Pond]].",
      provider: SCRATCH_PROVIDER_ID,
      source: "manual",
    },
    OWNER,
  );
  write("Pond.md", "Repair the pond pump", "w1");
  await expect.poll(() => facts("w1"), WAIT).toEqual([expect.stringMatching(/^core\.jobs: Order/)]);

  const added = await w.addPaste(
    "mail",
    { text: "It leaks.", from: "Kim <kim@example.com>", subject: "Repair of the pond pump" },
    OWNER,
  );
  // Syncs stand still while paused.
  await w.sync.sync("mail");
  await expect
    .poll(() => facts("w1"), WAIT)
    .toEqual([
      expect.stringMatching(/^core\.threads: .*Repair of the pond pump/),
      expect.stringMatching(/^core\.jobs: /),
    ]);
  // Who wrote what stays where it was: a snapshot only points there.
  const [file] = readdirSync(path.join(folder, "Context"));
  expect(readFileSync(path.join(folder, "Context", file as string), "utf8")).not.toContain("leaks");

  await w.removePaste("mail", added?.paste.id as string, OWNER);
  await w.sync.sync("mail");
  await expect.poll(() => facts("w1"), WAIT).toHaveLength(1);

  unlinkSync(path.join(folder, "Work", "Pond.md"));
  await expect.poll(() => readdirSync(path.join(folder, "Context")), WAIT).toEqual([]);
  // The other workspace has the same work item and none of the sources.
  expect(await two.facts("w1")).toBeNull();
  expect(s.errors).toEqual([]);
}, 60_000);

it("asks the providers of enabled packs only", async () => {
  const s = setup();
  const { w, write, facts } = await s.open("one", ["garden"]);
  write("Pond.md", "Pond", "w1");
  await expect.poll(() => facts("w1"), WAIT).toEqual(["garden.weather: dry"]);
  await w.packs.disable("garden");
  await expect.poll(() => facts("w1"), WAIT).toEqual([]);
  await w.packs.enable("garden");
  await expect.poll(() => facts("w1"), WAIT).toEqual(["garden.weather: dry"]);
  expect(s.errors).toEqual([]);
}, 60_000);

it("waits as long as the config says, and stops with the workspace", async () => {
  const clock = new FakeClock();
  const { open, errors } = setup(clock);
  const { w, write, facts, close } = await open("one", ["garden"]);
  await w.watcher.idle();
  await w.snapshots.idle();
  write("Pond.md", "Pond", "w1");
  w.watcher.notify("Work/Pond.md");
  await w.watcher.idle();
  await clock.tick(900);
  expect(await facts("w1")).toBeNull();
  await clock.tick(200);
  await w.snapshots.idle();
  expect(await facts("w1")).toEqual(["garden.weather: dry"]);
  await close();
  expect(clock.pending()).toBe(0);
  expect(errors).toEqual([]);
});

it("refuses a time that cannot be kept", () => {
  const ok = (context: unknown) =>
    workspaceConfigSchema.safeParse({ id: "a", name: "A", type: "personal", path: "/a", context })
      .success;
  expect(ok(undefined)).toBe(true);
  expect(ok({ update_within_seconds: 60 })).toBe(true);
  expect(ok({ update_within_seconds: 5 })).toBe(false);
  expect(ok({ within: 60 })).toBe(false);
});
