import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConversationFullError,
  ConversationStore,
  MAX_CONVERSATION_MESSAGES,
  MAX_TITLE_CHARS,
  NoSuchConversationError,
  titleFrom,
} from "./conversation-store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup(workspaceId = "ws-a", dir?: string) {
  let root = dir;
  if (!root) {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    root = t.dir;
  }
  const clock = new FakeClock();
  let n = 0;
  const store = new ConversationStore({
    internalDir: root,
    workspaceId,
    clock,
    newId: () => `id-${workspaceId}-${++n}`,
  });
  return { store, clock, root };
}

const msg = (id: string, content: string, role: "user" | "assistant" = "user") => ({
  id,
  role,
  content,
  at: new Date(0).toISOString(),
});

describe("titleFrom", () => {
  it("uses the first question on one line, capped", () => {
    expect(titleFrom("  Plan my\n afternoon  ")).toBe("Plan my afternoon");
    const long = titleFrom("x".repeat(500));
    expect(long).toHaveLength(MAX_TITLE_CHARS);
    expect(long.endsWith("...")).toBe(true);
    expect(titleFrom("   ")).toBe("New conversation");
  });
});

describe("ConversationStore", () => {
  it("creates one file per conversation under chats/", async () => {
    const { store, root } = setup();
    const c = await store.create("What did I do yesterday?");
    expect(c).toMatchObject({
      workspace_id: "ws-a",
      title: "What did I do yesterday?",
      messages: [],
    });
    expect(store.dir).toBe(path.join(root, "chats"));
    expect(existsSync(path.join(root, "chats", `${c.id}.json`))).toBe(true);
  });

  it("appends messages and bumps updated_at", async () => {
    const { store, clock } = setup();
    const c = await store.create("q");
    await clock.tick(1000);
    const after = await store.append(c.id, [msg("m1", "hello"), msg("m2", "hi", "assistant")]);
    expect(after.messages.map((m) => m.content)).toEqual(["hello", "hi"]);
    expect(after.messages[0]?.status).toBe("complete");
    expect(after.updated_at > c.updated_at).toBe(true);
    expect((await store.get(c.id))?.messages).toHaveLength(2);
  });

  it("serializes concurrent appends so none is lost", async () => {
    const { store } = setup();
    const c = await store.create("q");
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => store.append(c.id, [msg(`m${i}`, `${i}`)])),
    );
    expect((await store.get(c.id))?.messages).toHaveLength(20);
  });

  it("lists newest first", async () => {
    const { store, clock } = setup();
    const a = await store.create("first");
    await clock.tick(1000);
    const b = await store.create("second");
    await clock.tick(1000);
    await store.append(a.id, [msg("m1", "again")]);
    const list = await store.list();
    expect(list.map((s) => s.id)).toEqual([a.id, b.id]);
    expect(list[0]).toMatchObject({ title: "first", messages: 1 });
  });

  it("deletes the file, and the conversation stays gone for a new store on the same folder", async () => {
    const { store, root } = setup();
    const c = await store.create("q");
    expect(await store.delete(c.id)).toBe(true);
    expect(existsSync(path.join(root, "chats", `${c.id}.json`))).toBe(false);
    expect(await store.delete(c.id)).toBe(false);
    const again = setup("ws-a", root).store;
    expect(await again.get(c.id)).toBeUndefined();
    expect(await again.list()).toEqual([]);
  });

  it("never returns another workspace's conversation, even from its own folder", async () => {
    const { store: a, root } = setup("ws-a");
    const c = await a.create("secret plans");
    const b = setup("ws-b", root).store;
    expect(await b.get(c.id)).toBeUndefined();
    expect(await b.list()).toEqual([]);
    await expect(b.append(c.id, [msg("m", "x")])).rejects.toThrow(NoSuchConversationError);
    expect(await b.delete(c.id)).toBe(false);
    expect(await a.get(c.id)).toBeDefined();
  });

  it("treats bad ids as absent", async () => {
    const { store } = setup();
    expect(await store.get("../escape")).toBeUndefined();
    expect(await store.get("")).toBeUndefined();
    await expect(store.require("nope")).rejects.toThrow(NoSuchConversationError);
  });

  it("skips and reports an unreadable file when listing", async () => {
    const { store, root } = setup();
    const c = await store.create("ok");
    mkdirSync(path.join(root, "chats"), { recursive: true });
    writeFileSync(path.join(root, "chats", "broken.json"), "{ not json");
    const skipped: string[] = [];
    const list = await store.list((id) => skipped.push(id));
    expect(list.map((s) => s.id)).toEqual([c.id]);
    expect(skipped).toEqual(["broken"]);
  });

  it("refuses to grow past the message cap", async () => {
    const { store } = setup();
    const c = await store.create("q");
    const many = Array.from({ length: MAX_CONVERSATION_MESSAGES }, (_, i) => msg(`m${i}`, "x"));
    await store.append(c.id, many);
    await expect(store.append(c.id, [msg("one-more", "x")])).rejects.toThrow(ConversationFullError);
  });

  it("validates messages", async () => {
    const { store } = setup();
    const c = await store.create("q");
    await expect(
      store.append(c.id, [{ ...msg("m", "x"), role: "system" as "user" }]),
    ).rejects.toThrow();
  });
});
