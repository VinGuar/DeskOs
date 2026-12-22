import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AtomicFs,
  nodeAtomicFs,
  PathGate,
  pathGate,
  readFileGuarded,
  writeFileAtomic,
} from "./atomic.ts";

let cleanup: () => void = () => {};
afterEach(() => cleanup());

function temp(): string {
  const t = makeTempDir();
  cleanup = t.cleanup;
  return t.dir;
}

function codeError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

describe("writeFileAtomic", () => {
  it("creates the file and missing parent folders", async () => {
    const dir = temp();
    const file = path.join(dir, "a", "b", "note.md");
    await writeFileAtomic(file, "hello");
    expect(readFileSync(file, "utf8")).toBe("hello");
  });

  it("replaces existing content and leaves no temp files", async () => {
    const dir = temp();
    const file = path.join(dir, "x.json");
    writeFileSync(file, "old");
    await writeFileAtomic(file, "new");
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(readdirSync(dir)).toEqual(["x.json"]);
  });

  it("handles spaces and unicode in the path", async () => {
    const dir = temp();
    const file = path.join(dir, "My Notes", "café 日本.md");
    await writeFileAtomic(file, "ok");
    expect(readFileSync(file, "utf8")).toBe("ok");
  });

  it("crash mid-write leaves the old file intact and cleans up the temp file", async () => {
    const dir = temp();
    const file = path.join(dir, "x.md");
    writeFileSync(file, "old content");
    const crashing: AtomicFs = {
      ...nodeAtomicFs,
      async writeFile(f, data) {
        // Partial write, then the process "dies".
        writeFileSync(f, String(data).slice(0, 3));
        throw codeError("EIO");
      },
    };
    await expect(writeFileAtomic(file, "new content", { fs: crashing })).rejects.toThrow("EIO");
    expect(readFileSync(file, "utf8")).toBe("old content");
    expect(readdirSync(dir)).toEqual(["x.md"]);
  });

  it("failed rename leaves the old file intact", async () => {
    const dir = temp();
    const file = path.join(dir, "x.md");
    writeFileSync(file, "old");
    const failing: AtomicFs = {
      ...nodeAtomicFs,
      rename: async () => {
        throw codeError("ENOSPC");
      },
    };
    await expect(writeFileAtomic(file, "new", { fs: failing })).rejects.toThrow("ENOSPC");
    expect(readFileSync(file, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["x.md"]);
  });

  it("retries EPERM and EBUSY on rename, as Windows returns while the target is held open", async () => {
    const dir = temp();
    const file = path.join(dir, "x.md");
    const codes = ["EPERM", "EBUSY", "EACCES"];
    let calls = 0;
    const flaky: AtomicFs = {
      ...nodeAtomicFs,
      async rename(from, to) {
        const code = codes[calls++];
        if (code) throw codeError(code);
        await nodeAtomicFs.rename(from, to);
      },
    };
    await writeFileAtomic(file, "done", { fs: flaky, retryDelaysMs: [0, 0, 0] });
    expect(calls).toBe(4);
    expect(readFileSync(file, "utf8")).toBe("done");
  });

  it("gives up after the retry budget", async () => {
    const dir = temp();
    const stuck: AtomicFs = {
      ...nodeAtomicFs,
      rename: async () => {
        throw codeError("EBUSY");
      },
    };
    await expect(
      writeFileAtomic(path.join(dir, "x.md"), "y", { fs: stuck, retryDelaysMs: [0, 0] }),
    ).rejects.toThrow("EBUSY");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("does not retry other errors", async () => {
    const dir = temp();
    let calls = 0;
    const broken: AtomicFs = {
      ...nodeAtomicFs,
      rename: async () => {
        calls++;
        throw codeError("ENOENT");
      },
    };
    await expect(
      writeFileAtomic(path.join(dir, "x.md"), "y", { fs: broken, retryDelaysMs: [0, 0] }),
    ).rejects.toThrow("ENOENT");
    expect(calls).toBe(1);
  });
});

describe("PathGate", () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  it("lets readers share and makes a rename wait for them", async () => {
    const gate = new PathGate();
    const order: string[] = [];
    const r1 = deferred();
    const r2 = deferred();
    const a = gate.read("f", async () => {
      order.push("read 1 start");
      await r1.promise;
      order.push("read 1 end");
    });
    const b = gate.read("f", async () => {
      order.push("read 2 start");
      await r2.promise;
      order.push("read 2 end");
    });
    const w = gate.write("f", async () => {
      order.push("write");
    });
    await tick();
    expect(order).toEqual(["read 1 start", "read 2 start"]);
    r1.resolve();
    await tick();
    expect(order).not.toContain("write");
    r2.resolve();
    await Promise.all([a, b, w]);
    expect(order.at(-1)).toBe("write");
    expect(gate.size).toBe(0);
  });

  it("holds new readers back while a rename waits, so reads cannot starve it", async () => {
    const gate = new PathGate();
    const order: string[] = [];
    const first = deferred();
    const a = gate.read("f", async () => {
      await first.promise;
      order.push("old reader");
    });
    const w = gate.write("f", async () => {
      order.push("write");
    });
    await tick();
    const late = gate.read("f", async () => {
      order.push("late reader");
    });
    await tick();
    expect(order).toEqual([]);
    first.resolve();
    await Promise.all([a, w, late]);
    expect(order).toEqual(["old reader", "write", "late reader"]);
  });

  it("runs writes to one path one at a time and other paths freely", async () => {
    const gate = new PathGate();
    const hold = deferred();
    const order: string[] = [];
    const w1 = gate.write("f", async () => {
      await hold.promise;
      order.push("w1");
    });
    const w2 = gate.write("f", async () => {
      order.push("w2");
    });
    const other = gate.read("g", async () => {
      order.push("g");
    });
    await other;
    expect(order).toEqual(["g"]);
    hold.resolve();
    await Promise.all([w1, w2]);
    expect(order).toEqual(["g", "w1", "w2"]);
  });

  it("releases the path when the work throws", async () => {
    const gate = new PathGate();
    await expect(
      gate.write("f", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(
      gate.read("f", async () => {
        throw new Error("bang");
      }),
    ).rejects.toThrow("bang");
    expect(gate.size).toBe(0);
    expect(await gate.read("f", async () => 1)).toBe(1);
  });

  it("treats differently cased paths as one file where the file system does", async () => {
    if (process.platform === "linux") return;
    const gate = new PathGate();
    const hold = deferred();
    let wrote = false;
    const r = gate.read("C:/Data/F.json", () => hold.promise);
    const w = gate.write("c:/data/f.json", async () => {
      wrote = true;
    });
    await tick();
    expect(wrote).toBe(false);
    hold.resolve();
    await Promise.all([r, w]);
    expect(wrote).toBe(true);
  });

  it("steady guarded reads never make an atomic write fail", async () => {
    const dir = temp();
    const file = path.join(dir, "record.json");
    await writeFileAtomic(file, "0");
    let stop = false;
    const readers = Array.from({ length: 4 }, async () => {
      while (!stop) {
        await readFileGuarded(file);
      }
    });
    // No retries: without the gate, Windows fails these renames under reads.
    for (let i = 1; i <= 40; i++) await writeFileAtomic(file, String(i), { retryDelaysMs: [] });
    stop = true;
    await Promise.all(readers);
    expect(readFileSync(file, "utf8")).toBe("40");
    expect(pathGate.size).toBe(0);
  });
});
