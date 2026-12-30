import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { connectedItems } from "./connected-items.ts";
import { SyncedItemStore } from "./synced-items.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

describe("connectedItems", () => {
  it("shows only what may be read now, and tells of changes until stopped", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    const store = new SyncedItemStore({
      internalDir: t.dir,
      workspaceId: "ws",
      clock: new FakeClock(),
    });
    let known = [
      { id: "team", kind: "chat" },
      { id: "post", kind: "email" },
    ];
    const items = connectedItems(store, { describing: () => known });
    const heard: unknown[] = [];
    const stop = items.subscribe((...change) => heard.push(change));
    await store.store("team", [{ source_id: "a", kind: "chat.message", data: { n: 1 } }]);

    expect(items.workspaceId).toBe("ws");
    expect(items.connectors("chat")).toEqual(["team"]);
    expect(await items.list("team")).toMatchObject([{ source_id: "a", data: { n: 1 } }]);
    expect(await items.get("team", "a")).toMatchObject({ data: { n: 1 } });
    expect(await items.get("team", "b")).toBeUndefined();
    expect(heard).toEqual([["team", ["a"]]]);

    stop();
    known = [];
    await store.store("team", [{ source_id: "b", kind: "chat.message", data: {} }]);
    expect(heard).toHaveLength(1);
    expect(items.connectors("chat")).toEqual([]);
    expect(await items.list("team")).toEqual([]);
    expect(await items.get("team", "a")).toBeUndefined();
  });
});
