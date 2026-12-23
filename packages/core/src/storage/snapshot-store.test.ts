import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { SnapshotStore } from "./snapshot-store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  return { dir: t.dir, store: new SnapshotStore(t.dir, z.object({ n: z.number() })) };
}

describe("SnapshotStore", () => {
  it("keeps the last snapshot and the one before", async () => {
    const { dir, store } = setup();
    const one = await store.save({ n: 1 }, null);
    const two = await store.save({ n: 2 }, one);
    expect([await store.load(one), await store.load(two)]).toEqual([{ n: 1 }, { n: 2 }]);
    const three = await store.save({ n: 3 }, two);
    expect(await store.load(one)).toBeNull();
    expect(await store.load(two)).toEqual({ n: 2 });
    expect(await store.save({ n: 3 }, three)).toBe(three);
    expect(readdirSync(dir)).toEqual([`${three}.json`]);
  });

  it("a damaged snapshot counts as gone", async () => {
    const { dir, store } = setup();
    const name = await store.save({ n: 1 }, null);
    writeFileSync(path.join(dir, `${name}.json`), "{");
    expect(await store.load(name)).toBeNull();
  });
});
