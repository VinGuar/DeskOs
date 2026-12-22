import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { ExtensionRegistry } from "../packs/extension-points.ts";
import {
  isInsideRoots,
  ScratchSandboxProvider,
  sandboxDirName,
  sandboxProviderPoint,
  splitLines,
} from "./sandbox.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function temp() {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

const signal = new AbortController().signal;

describe("isInsideRoots", () => {
  it("accepts the root and folders under it, refuses siblings and prefixes", () => {
    const dir = temp();
    const root = path.join(dir, "space");
    mkdirSync(path.join(root, "proj"), { recursive: true });
    mkdirSync(path.join(dir, "space-other"), { recursive: true });
    expect(isInsideRoots(root, [root])).toBe(true);
    expect(isInsideRoots(path.join(root, "proj"), [root])).toBe(true);
    expect(isInsideRoots(path.join(root, "proj", "..", ".."), [root])).toBe(false);
    expect(isInsideRoots(path.join(dir, "space-other"), [root])).toBe(false);
    expect(isInsideRoots(dir, [root])).toBe(false);
    expect(isInsideRoots(root, [])).toBe(false);
  });

  it("follows symlinks, so a link inside pointing outside is refused", () => {
    const dir = temp();
    const root = path.join(dir, "space");
    const outside = path.join(dir, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const link = path.join(root, "link");
    try {
      symlinkSync(outside, link, "junction");
    } catch {
      return; // Symlinks not permitted for this user: nothing to test.
    }
    expect(isInsideRoots(link, [root])).toBe(false);
  });
});

describe("sandboxDirName", () => {
  it("keeps it short and filesystem safe", () => {
    expect(sandboxDirName("3f2a9c1e-77aa-4b1c-9d0e-123456789abc")).toBe("3f2a9c1e77aa");
    expect(() => sandboxDirName("---")).toThrow();
  });
});

describe("splitLines", () => {
  it("counts lines the way a diff does", () => {
    expect(splitLines("")).toEqual([]);
    expect(splitLines("a")).toEqual(["a"]);
    expect(splitLines("a\n")).toEqual(["a"]);
    expect(splitLines("a\r\nb\r\n")).toEqual(["a", "b"]);
    expect(splitLines("a\n\n")).toEqual(["a", ""]);
  });
});

describe("ScratchSandboxProvider", () => {
  it("creates an empty folder, lists new files as added, and destroys it", async () => {
    const root = path.join(temp(), "sandboxes");
    const p = new ScratchSandboxProvider();
    const box = await p.create(
      { jobId: "job-1", workspaceId: "w", target: undefined, root, allowedRoots: [root] },
      signal,
    );
    expect(box.provider).toBe("scratch");
    expect(box.path).toBe(path.join(root, "job1"));
    mkdirSync(path.join(box.path, "notes"), { recursive: true });
    writeFileSync(path.join(box.path, "notes", "a.md"), "line one\nline two");
    writeFileSync(path.join(box.path, "image.bin"), Buffer.from([0, 1, 2]));
    const diff = await p.diff(box, { maxPatchBytes: 10_000 });
    expect(diff.files).toEqual([
      { path: "image.bin", status: "added", additions: null, deletions: null },
      { path: "notes/a.md", status: "added", additions: 2, deletions: 0 },
    ]);
    expect(diff.patch).toBe(
      [
        "--- /dev/null",
        "+++ b/notes/a.md",
        "@@ -0,0 +1,2 @@",
        "+line one",
        "+line two",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
    expect((await p.diff(box, { maxPatchBytes: 5 })).truncated).toBe(true);
    await p.destroy(box);
    await p.destroy(box);
    expect((await p.diff(box, { maxPatchBytes: 100 })).files).toEqual([]);
  });

  it("refuses a relative root and an aborted request", async () => {
    const p = new ScratchSandboxProvider();
    const spec = { jobId: "j", workspaceId: "w", target: undefined, root: "rel", allowedRoots: [] };
    await expect(p.create(spec, signal)).rejects.toThrow(/absolute/);
    const aborted = new AbortController();
    aborted.abort();
    await expect(p.create({ ...spec, root: temp() }, aborted.signal)).rejects.toThrow();
  });

  it("fits the sandbox-provider extension point and still works when called through it", async () => {
    const reg = new ExtensionRegistry();
    const p = new ScratchSandboxProvider();
    reg.add(sandboxProviderPoint, {
      id: "core.scratch",
      pack_id: "core",
      feature_id: "x",
      value: p,
    });
    expect(reg.get(sandboxProviderPoint, "core.scratch")?.value.label).toBe("Scratch folder");
    const stored = reg.get(sandboxProviderPoint, "core.scratch")?.value;
    expect(stored).toBe(p);
    const root = path.join(temp(), "boxes");
    const box = await stored?.create(
      { jobId: "j2", workspaceId: "w", target: undefined, root, allowedRoots: [root] },
      signal,
    );
    expect(box?.path).toBe(path.join(root, "j2"));
    expect(() =>
      reg.add(sandboxProviderPoint, {
        id: "bad",
        pack_id: "p",
        feature_id: "f",
        value: { label: "x" } as never,
      }),
    ).toThrow();
  });
});
