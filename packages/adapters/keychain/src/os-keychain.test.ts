import { randomBytes } from "node:crypto";
import path from "node:path";
import { SecretStore } from "@deskos/core";
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { OsKeychain } from "./os-keychain.ts";

/**
 * Talks to the real OS credential store, so it is opt-in: set
 * DESKOS_TEST_OS_KEYCHAIN=1. CI runners have no unlocked store on Linux and
 * may prompt on macOS. Listed in docs/TESTING.md.
 */
const enabled = process.env.DESKOS_TEST_OS_KEYCHAIN === "1";

describe("OsKeychain (no store needed)", () => {
  it("validates service and account names before touching the store", async () => {
    expect(() => new OsKeychain({ service: "" })).toThrow(/service/);
    expect(() => new OsKeychain({ service: "has space" })).toThrow(/service/);
    expect(new OsKeychain().service).toBe("deskos");
    const kc = new OsKeychain({ service: "deskos-test" });
    await expect(kc.get("")).rejects.toThrow(/account/);
    await expect(kc.set("x".repeat(201), "v")).rejects.toThrow(/account/);
  });
});

describe.runIf(enabled)("OsKeychain against the real store", () => {
  const service = `deskos-test-${randomBytes(4).toString("hex")}`;
  const kc = new OsKeychain({ service });
  const touched = new Set<string>();
  const cleanups: (() => void)[] = [];
  afterEach(async () => {
    for (const account of touched) await kc.delete(account).catch(() => {});
    touched.clear();
    for (const c of cleanups.splice(0)) c();
  });

  it("sets, gets, overwrites, and deletes", async () => {
    const account = "workspace:roundtrip";
    touched.add(account);
    expect(await kc.get(account)).toBeNull();
    await kc.set(account, "first");
    expect(await kc.get(account)).toBe("first");
    await kc.set(account, "second");
    expect(await kc.get(account)).toBe("second");
    expect(await kc.delete(account)).toBe(true);
    expect(await kc.delete(account)).toBe(false);
    expect(await kc.get(account)).toBeNull();
  });

  it("backs a SecretStore end to end", async () => {
    const t = makeTempDir();
    cleanups.push(t.cleanup);
    touched.add("workspace:ws-real");
    const make = () =>
      new SecretStore({
        internalDir: path.join(t.dir, ".deskos"),
        workspaceId: "ws-real",
        keychain: kc,
      });
    const value = ["v", "al", "ue-", "1"].join("");
    await make().set("connector/x/token", value);
    expect(await make().get("connector/x/token")).toBe(value);
    await make().destroy();
    expect(await kc.get("workspace:ws-real")).toBeNull();
  });
});
