import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { CorruptSecretsError, SecretStore, SecretsLockedError } from "./secret-store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

// Assembled at runtime so secret scanners never see a literal.
const token = ["tok", "en-", "abc", "123", "xyz"].join("");
const other = ["ref", "resh-", "987"].join("");

function setup(workspaceId = "ws-1") {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const internalDir = path.join(t.dir, ".deskos");
  const keychain = new FakeKeychain();
  const make = (id = workspaceId, dir = internalDir, kc = keychain) =>
    new SecretStore({ internalDir: dir, workspaceId: id, keychain: kc });
  const file = path.join(internalDir, "secrets.json");
  return { internalDir, keychain, make, file, t };
}

describe("SecretStore", () => {
  it("round trips values and never writes plaintext to disk", async () => {
    const { make, file, keychain } = setup();
    const store = make();
    expect(await store.get("connector/mail/token")).toBeNull();
    await store.set("connector/mail/token", token);
    await store.set("connector/mail/refresh", other);
    expect(await store.get("connector/mail/token")).toBe(token);
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(token);
    expect(text).not.toContain(other);
    expect(JSON.parse(text)).toMatchObject({ version: 1, workspace_id: "ws-1" });
    expect(keychain.accounts()).toEqual(["workspace:ws-1"]);
    // A fresh instance (new process) reads the same values through the keychain.
    expect(await make().get("connector/mail/refresh")).toBe(other);
  });

  it("reading an empty workspace creates no key", async () => {
    const { make, keychain } = setup();
    const store = make();
    expect(await store.get("a")).toBeNull();
    expect(await store.names()).toEqual([]);
    expect(await store.delete("a")).toBe(false);
    expect(keychain.accounts()).toEqual([]);
  });

  it("keeps one key per workspace and reads it from the keychain once", async () => {
    const { make, keychain } = setup();
    const store = make();
    await store.set("a", "1");
    await store.set("b", "2");
    await store.get("a");
    await store.get("b");
    expect(keychain.calls.filter((c) => c.op === "get")).toHaveLength(1);
    expect(keychain.calls.filter((c) => c.op === "set")).toHaveLength(1);
  });

  it("lists and deletes by name and prefix", async () => {
    const { make } = setup();
    const store = make();
    for (const n of ["connector/a/token", "connector/a/refresh", "connector/ab/token", "other"]) {
      await store.set(n, "v");
    }
    expect(await store.names()).toEqual([
      "connector/a/refresh",
      "connector/a/token",
      "connector/ab/token",
      "other",
    ]);
    expect(await store.names("connector/a")).toEqual(["connector/a/refresh", "connector/a/token"]);
    expect(await store.deletePrefix("connector/a")).toBe(2);
    expect(await store.deletePrefix("connector/a")).toBe(0);
    expect(await store.delete("other")).toBe(true);
    expect(await store.names()).toEqual(["connector/ab/token"]);
  });

  it("refuses bad names without echoing values", async () => {
    const { make } = setup();
    const store = make();
    for (const bad of ["", "A", "a//b", "/a", "a/", "../x", "a b", "x".repeat(201)]) {
      await expect(store.set(bad, token)).rejects.toThrow(/invalid secret name/);
    }
    await expect(store.set("ok", 42 as never)).rejects.toThrow(TypeError);
    await expect(store.set("..", token)).rejects.toThrow(/invalid secret name/);
  });

  it("a lost key locks the store instead of replacing it", async () => {
    const { make, keychain, file } = setup();
    await make().set("a", token);
    keychain.poke("workspace:ws-1", undefined);
    const store = make();
    await expect(store.get("a")).rejects.toBeInstanceOf(SecretsLockedError);
    await expect(store.set("b", "x")).rejects.toBeInstanceOf(SecretsLockedError);
    expect(keychain.accounts()).toEqual([]);
    expect(readFileSync(file, "utf8")).toContain('"a"');

    // reset path: destroy, then start over
    await store.destroy();
    expect(existsSync(file)).toBe(false);
    await store.set("b", "x");
    expect(await store.get("b")).toBe("x");
  });

  it("a garbled key in the keychain locks the store", async () => {
    const { make, keychain } = setup();
    await make().set("a", token);
    keychain.poke("workspace:ws-1", "not-a-key");
    await expect(make().get("a")).rejects.toThrow(/not a valid key/);
  });

  it("a locked keychain surfaces as a rejection", async () => {
    const { make, keychain } = setup();
    await make().set("a", token);
    keychain.locked = true;
    await expect(make().get("a")).rejects.toThrow(/locked/);
  });

  it("an entry moved to another name or workspace does not open", async () => {
    const { make, file, keychain, t } = setup();
    const store = make();
    await store.set("a", token);
    await store.set("b", other);
    const json = JSON.parse(readFileSync(file, "utf8"));
    json.entries.b = json.entries.a;
    writeFileSync(file, JSON.stringify(json));
    const err = await make()
      .get("b")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CorruptSecretsError);
    expect(String(err)).not.toContain(token);

    // Same key, different workspace id: the file is refused outright.
    const twoDir = path.join(t.dir, "two");
    keychain.poke("workspace:ws-2", keychain.peek("workspace:ws-1"));
    json.workspace_id = "ws-2";
    json.entries = { a: JSON.parse(readFileSync(file, "utf8")).entries.a };
    const { mkdirSync } = await import("node:fs");
    mkdirSync(twoDir, { recursive: true });
    writeFileSync(path.join(twoDir, "secrets.json"), JSON.stringify(json));
    await expect(make("ws-2", twoDir).get("a")).rejects.toBeInstanceOf(CorruptSecretsError);
  });

  it("refuses a file that belongs to another workspace or is not a secrets file", async () => {
    const { make, file } = setup();
    await make().set("a", token);
    await expect(make("ws-2").get("a")).rejects.toThrow(/belongs to workspace ws-1/);
    writeFileSync(file, "{ not json");
    await expect(make().get("a")).rejects.toBeInstanceOf(CorruptSecretsError);
    writeFileSync(file, JSON.stringify({ version: 2, workspace_id: "ws-1", entries: {} }));
    await expect(make().names()).rejects.toBeInstanceOf(CorruptSecretsError);
  });

  it("tampered ciphertext does not open", async () => {
    const { make, file } = setup();
    await make().set("a", token);
    const json = JSON.parse(readFileSync(file, "utf8"));
    const data = Buffer.from(json.entries.a.data, "base64");
    data[0] = (data[0] ?? 0) ^ 1;
    json.entries.a.data = data.toString("base64");
    writeFileSync(file, JSON.stringify(json));
    await expect(make().get("a")).rejects.toBeInstanceOf(CorruptSecretsError);
  });

  it("concurrent writes all land", async () => {
    const { make } = setup();
    const store = make();
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.set(`k${i}`, `v${i}`)));
    expect(await store.names()).toHaveLength(20);
    expect(await make().get("k7")).toBe("v7");
  });

  it("two workspaces get separate keys and files", async () => {
    const one = setup("ws-1");
    const two = setup("ws-2");
    const keychain = new FakeKeychain();
    const a = one.make("ws-1", one.internalDir, keychain);
    const b = two.make("ws-2", two.internalDir, keychain);
    await a.set("x", "one");
    await b.set("x", "two");
    expect(await a.get("x")).toBe("one");
    expect(await b.get("x")).toBe("two");
    expect(keychain.accounts()).toEqual(["workspace:ws-1", "workspace:ws-2"]);
    expect(keychain.peek("workspace:ws-1")).not.toBe(keychain.peek("workspace:ws-2"));
    await a.destroy();
    expect(keychain.accounts()).toEqual(["workspace:ws-2"]);
    expect(await b.get("x")).toBe("two");
  });

  it("requires a workspace id", () => {
    expect(
      () => new SecretStore({ internalDir: "x", workspaceId: "", keychain: new FakeKeychain() }),
    ).toThrow();
  });

  it("non-ENOENT read errors propagate", async () => {
    const { make, file } = setup();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(file, { recursive: true });
    await expect(make().get("a")).rejects.toThrow();
  });
});
