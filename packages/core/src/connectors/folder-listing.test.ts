import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { listFolder, openInFolder } from "./folder-listing.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const LIMITS = { files: 100, entries: 100 };
const signal = () => new AbortController().signal;

function setup() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const root = path.join(t.dir, "notes");
  const outside = path.join(t.dir, "private");
  mkdirSync(path.join(root, "sub"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(root, "sub", "plan.md"), "inside\n");
  writeFileSync(path.join(outside, "plan.md"), "outside\n");
  return { t, root, outside };
}

const read = async (root: string, file: string) => {
  const handle = await openInFolder(root, file);
  try {
    return (await handle.readFile()).toString("utf8");
  } finally {
    await handle.close();
  }
};

describe("openInFolder", () => {
  it("opens a file the listing found", async () => {
    const { root } = setup();
    const listing = await listFolder(root, () => true, LIMITS, signal());
    expect([...listing.found.keys()]).toEqual(["sub/plan.md"]);
    expect(await read(root, "sub/plan.md")).toBe("inside\n");
  });

  it("refuses a file a folder on the way now leads outside to", async () => {
    const { t, root, outside } = setup();
    await listFolder(root, () => true, LIMITS, signal());
    // Swapped after the listing. A junction needs no rights on Windows; elsewhere a link.
    renameSync(path.join(root, "sub"), path.join(t.dir, "old-sub"));
    symlinkSync(outside, path.join(root, "sub"), "junction");
    await expect(read(root, "sub/plan.md")).rejects.toThrow(/no longer inside the folder/);
  });

  it("refuses a file that is not a file", async () => {
    const { root } = setup();
    await expect(read(root, "sub")).rejects.toThrow();
  });
});
