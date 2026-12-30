/** M5-T02 part 2a: work items and their briefs over a real daemon, with AI off (F3 AC2). */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type BusEvent, PackCatalog, workItemChangedTopic } from "@deskos/core";
import { FakeOsAdapter } from "@deskos/os-fake";
import { FakeChatModel, FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, expect, it } from "vitest";
import { Daemon } from "./daemon.ts";
import { MAX_WORK_ITEMS } from "./work-routes.ts";

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON in assertions; the expectations check the shapes.
type Loose = any;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const WAIT = { timeout: 15_000 };
const AT = "2026-12-30T09:00:00Z";

async function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const write = (name: string, fields: string) => {
    const file = path.join(t.dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `---\ncreated_at: ${AT}\nupdated_at: ${AT}\n${fields}\n---\n`);
  };
  return { dir: t.dir, write };
}

async function start(dir: string) {
  const configDir = path.join(dir, "config");
  mkdirSync(configDir, { recursive: true });
  const workspace = (id: string, type: string) => ({
    id,
    name: id,
    type,
    path: path.join(dir, id),
    context: { update_within_seconds: 20 },
    modes: [{ id: `desk-${id}`, layout: [{ monitor: 1, open: [{ app: "Planner" }] }] }],
  });
  // AI is off in an employer workspace unless the config says otherwise.
  const workspaces = [workspace("a", "employer"), workspace("b", "personal")];
  writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ workspaces }));
  const model = new FakeChatModel();
  const daemon = await Daemon.start({
    configDir,
    keychain: new FakeKeychain(),
    catalog: new PackCatalog([]),
    port: 0,
    chatModel: model,
    os: new FakeOsAdapter(),
  });
  cleanups.push(() => daemon.stop(0));
  const events: BusEvent[] = [];
  daemon.bus.subscribe(workItemChangedTopic, (e) => void events.push(e));
  const get = async (p: string) => {
    const res = await fetch(`${daemon.url}/api/workspaces/${p}`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    return { status: res.status, json: (await res.json()) as Loose };
  };
  const chooseMode = async (ws: string, body: unknown) => {
    const res = await fetch(`${daemon.url}/api/workspaces/${ws}/work-items/mode`, {
      method: "PUT",
      headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Loose };
  };
  return { get, chooseMode, events, model };
}

it("lists work items and tells where one stands, without AI, in its own workspace", async () => {
  const s = await setup();
  s.write("a/Work/Pond.md", "id: w/1 ?\ntype: work-item\ntitle: Repair the pond");
  const { get, events, model } = await start(s.dir);
  const brief = async (ws = "a") =>
    await get(`${ws}/work-items/brief?id=${encodeURIComponent("w/1 ?")}`);

  const pond = { id: "w/1 ?", title: "Repair the pond", status: "open", path: "Work/Pond.md" };
  expect((await get("a/work-items")).json).toEqual({ work_items: [pond], total: 1 });
  expect((await brief()).json.brief).toMatchObject({ work_item: pond, last: null, next: null });

  s.write("a/Threads/Pump.md", 'id: t1\ntype: thread\ntitle: The pump\nwork_item: "w/1 ?"');
  await expect
    .poll(async () => (await brief()).json.brief.state, WAIT)
    .toMatchObject([{ value: "The pump", source: { kind: "note", id: "Threads/Pump.md" } }]);
  // The UI hears of it.
  expect(events.map((e) => [e.workspace_id, e.payload])).toContainEqual([
    "a",
    { work_item: "w/1 ?" },
  ]);
  // Where the fact leads is what Ask's citations open.
  expect((await get("a/chat/source?kind=note&id=Threads%2FPump.md")).status).toBe(200);

  expect((await get("b/work-items")).json).toEqual({ work_items: [], total: 0 });
  expect(await brief("b")).toMatchObject({ status: 404, json: { error: "unknown_work_item" } });
  expect((await get("a/work-items/brief")).status).toBe(400);
  expect(model.calls).toHaveLength(0);
}, 40_000);

it("keeps the chosen mode in the work item's note, and nothing else changes there", async () => {
  const s = await setup();
  s.write("a/Work/Pond.md", "id: w1\ntype: work-item\ntitle: Repair the pond\nfish: 2");
  const { get, chooseMode, events } = await start(s.dir);
  const file = path.join(s.dir, "a/Work/Pond.md");
  writeFileSync(file, `${readFileSync(file, "utf8")}My own words.\n`);
  const mode = async () => (await get("a/work-items/brief?id=w1")).json.brief.work_item.mode;

  expect(await chooseMode("a", { id: "w1", mode: "desk-a" })).toMatchObject({ status: 200 });
  expect(await mode()).toBe("desk-a");
  const text = readFileSync(file, "utf8");
  expect(text).toContain("mode: desk-a");
  expect(text).toContain("fish: 2");
  expect(text).toContain("My own words.");
  expect(events.map((e) => e.payload)).toContainEqual({ work_item: "w1" });
  const { entries } = (await get("a/audit")).json;
  expect(entries).toContainEqual(
    expect.objectContaining({ action: "work_item.mode_set", target: "w1" }),
  );

  // Another workspace's mode, one nobody made, and a work item that is not there.
  for (const wrong of ["desk-b", "nope", "../x"]) {
    expect(await chooseMode("a", { id: "w1", mode: wrong })).toMatchObject({
      status: 404,
      json: { error: "unknown_mode" },
    });
  }
  expect(await chooseMode("b", { id: "w1", mode: "desk-b" })).toMatchObject({
    status: 404,
    json: { error: "unknown_work_item" },
  });
  expect((await chooseMode("a", { id: "w1" })).status).toBe(400);
  expect(await mode()).toBe("desk-a");

  expect((await chooseMode("a", { id: "w1", mode: null })).status).toBe(200);
  expect(await mode()).toBeUndefined();
  expect(readFileSync(file, "utf8")).not.toContain("mode:");
}, 40_000);

it("cuts a very long list, and says how long it is", async () => {
  const s = await setup();
  for (let i = 0; i <= MAX_WORK_ITEMS; i++)
    s.write(`a/Work/${i}.md`, `id: w${i}\ntype: work-item\ntitle: Item ${i}`);
  const { get } = await start(s.dir);
  const { json } = await get("a/work-items");
  expect(json.work_items).toHaveLength(MAX_WORK_ITEMS);
  expect(json.total).toBe(MAX_WORK_ITEMS + 1);
}, 40_000);
