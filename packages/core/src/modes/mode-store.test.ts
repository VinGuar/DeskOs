import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CorruptRecordError } from "../storage/json-store.ts";
import type { ModeInput } from "./mode.ts";
import { MAX_MODES, ModeConflictError, ModeStore, UnknownModeError } from "./mode-store.ts";

let dir: string;
let store: ModeStore;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "deskos-modes-"));
  store = new ModeStore({ file: path.join(dir, ".deskos", "modes.json") });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const mode = (id: string, extra: Partial<ModeInput> = {}): ModeInput => ({
  id,
  layout: [{ monitor: 1, open: [{ deskos: "dashboard" }] }],
  ...extra,
});

describe("ModeStore", () => {
  it("starts empty, saves in order, and reads back with defaults applied", async () => {
    expect(await store.list()).toEqual([]);
    await store.save(mode("deep-work", { hotkey: "Ctrl+Alt+1" }));
    await store.save(mode("calls"));
    expect((await store.list()).map((m) => m.id)).toEqual(["deep-work", "calls"]);
    expect(await store.get("calls")).toEqual({
      id: "calls",
      layout: [{ monitor: 1, zone: "full", open: [{ deskos: "dashboard" }] }],
    });
    expect(await store.get("nope")).toBeUndefined();
  });

  it("edits in place, renames, and refuses a taken id or a missing original", async () => {
    await store.save(mode("a"));
    await store.save(mode("b"));
    await store.save(mode("c"));
    await store.save(mode("b2", { name: "Bee" }), { replaces: "b" });
    expect((await store.list()).map((m) => m.id)).toEqual(["a", "b2", "c"]);
    await store.save(mode("c", { name: "Same id" }), { replaces: "c" });
    expect((await store.get("c"))?.name).toBe("Same id");
    await expect(store.save(mode("a"))).rejects.toMatchObject({ code: "mode_exists" });
    await expect(store.save(mode("a"), { replaces: "c" })).rejects.toBeInstanceOf(
      ModeConflictError,
    );
    await expect(store.save(mode("z"), { replaces: "gone" })).rejects.toBeInstanceOf(
      UnknownModeError,
    );
  });

  it("keeps hotkeys unique, comparing normalized combos", async () => {
    await store.save(mode("a", { hotkey: "Ctrl+Alt+1" }));
    await expect(store.save(mode("b", { hotkey: "alt+ctrl+1" }))).rejects.toMatchObject({
      code: "hotkey_taken",
      message: "Ctrl+Alt+1 already opens a",
    });
    // A mode keeps its own hotkey when edited.
    await store.save(mode("a", { hotkey: "Alt+Ctrl+1", name: "A" }), { replaces: "a" });
  });

  it("removes and reorders", async () => {
    for (const id of ["a", "b", "c"]) await store.save(mode(id));
    expect(await store.remove("b")).toBe(true);
    expect(await store.remove("b")).toBe(false);
    expect((await store.reorder(["c", "a"])).map((m) => m.id)).toEqual(["c", "a"]);
    expect((await store.list()).map((m) => m.id)).toEqual(["c", "a"]);
    await expect(store.reorder(["c"])).rejects.toBeInstanceOf(UnknownModeError);
    await expect(store.reorder(["c", "c"])).rejects.toBeInstanceOf(UnknownModeError);
    await expect(store.reorder(["c", "x"])).rejects.toBeInstanceOf(UnknownModeError);
  });

  it("refuses invalid modes before touching the file, and caps the count", async () => {
    await expect(store.save({ id: "Bad Id", layout: [] } as ModeInput)).rejects.toThrow();
    expect(await store.list()).toEqual([]);
    for (let i = 0; i < MAX_MODES; i++) await store.save(mode(`m${i}`));
    await expect(store.save(mode("one-more"))).rejects.toMatchObject({ code: "too_many_modes" });
  });

  it("serializes concurrent saves so none is lost", async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.save(mode(`m${i}`))));
    expect(await store.list()).toHaveLength(20);
  });

  it("reports a corrupt file rather than treating it as empty", async () => {
    await store.save(mode("a"));
    writeFileSync(store.file, "{not json");
    await expect(store.list()).rejects.toBeInstanceOf(CorruptRecordError);
    writeFileSync(store.file, JSON.stringify({ version: 1, modes: [{ id: "x" }] }));
    await expect(store.save(mode("b"))).rejects.toBeInstanceOf(CorruptRecordError);
  });
});
