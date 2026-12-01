import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { errorCode, writeFileAtomic } from "../storage/atomic.ts";
import { KeyedLock } from "../util/keyed-lock.ts";

/**
 * The OS keychain, reduced to what DeskOS needs: small strings by account
 * name under one service. Real implementation: `@deskos/keychain`. Test
 * double: `FakeKeychain` in `@deskos/testkit`.
 */
export interface Keychain {
  /** null when there is no entry. Rejects when the store is locked or denied. */
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  /** false when there was no entry. */
  delete(account: string): Promise<boolean>;
}

/** Secret names: lowercase segments joined by `/`, for example `connector/mail-1/token`. */
const NAME = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;
const MAX_NAME = 200;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const FILE_VERSION = 1;

const b64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);
const sealedSchema = z.object({ iv: b64, tag: b64, data: b64 });
const fileSchema = z.object({
  version: z.literal(FILE_VERSION),
  workspace_id: z.string().min(1),
  entries: z.record(z.string(), sealedSchema),
});
type SecretsFile = z.output<typeof fileSchema>;
type Sealed = z.output<typeof sealedSchema>;

/** The file has sealed secrets but the keychain has no usable key for them. */
export class SecretsLockedError extends Error {
  constructor(workspaceId: string, detail: string) {
    super(`secrets for workspace ${workspaceId} are locked: ${detail}`);
    this.name = "SecretsLockedError";
  }
}

/** The secrets file, or one entry in it, cannot be read or does not open. Never includes values. */
export class CorruptSecretsError extends Error {
  constructor(detail: string) {
    super(`secrets file is unreadable: ${detail}`);
    this.name = "CorruptSecretsError";
  }
}

export interface SecretStoreOptions {
  /** The workspace's `.deskos` folder. Secrets go in `secrets.json` in it. */
  internalDir: string;
  workspaceId: string;
  keychain: Keychain;
}

/**
 * Secrets for one workspace (SPEC 9.6). Values are sealed with AES-256-GCM
 * under a per-workspace key kept in the OS keychain. Design: DECISIONS.md
 * "Connectors and secrets (M1-T06)".
 */
export class SecretStore {
  readonly workspaceId: string;
  readonly #file: string;
  readonly #keychain: Keychain;
  readonly #account: string;
  readonly #lock = new KeyedLock();
  #key: Buffer | null = null;

  constructor(opts: SecretStoreOptions) {
    if (opts.workspaceId.length === 0) throw new Error("workspaceId is required");
    this.workspaceId = opts.workspaceId;
    this.#file = path.join(opts.internalDir, "secrets.json");
    this.#keychain = opts.keychain;
    this.#account = `workspace:${opts.workspaceId}`;
  }

  async get(name: string): Promise<string | null> {
    requireName(name);
    return this.#serial(async () => {
      const file = await this.#read();
      const sealed = file?.entries[name];
      if (!sealed) return null;
      const key = await this.#existingKey();
      return this.#open(key, name, sealed);
    });
  }

  async set(name: string, value: string): Promise<void> {
    requireName(name);
    if (typeof value !== "string") throw new TypeError("secret value must be a string");
    await this.#serial(async () => {
      const file = (await this.#read()) ?? this.#empty();
      const key =
        Object.keys(file.entries).length > 0
          ? await this.#existingKey()
          : await this.#keyForWrite();
      file.entries[name] = this.#seal(key, name, value);
      await this.#write(file);
    });
  }

  async delete(name: string): Promise<boolean> {
    requireName(name);
    return this.#serial(async () => {
      const file = await this.#read();
      if (!file || !(name in file.entries)) return false;
      delete file.entries[name];
      await this.#write(file);
      return true;
    });
  }

  /** Names, sorted. With a prefix, only names equal to it or under `prefix/`. */
  async names(prefix?: string): Promise<string[]> {
    if (prefix !== undefined) requireName(prefix);
    return this.#serial(async () => {
      const file = await this.#read();
      return Object.keys(file?.entries ?? {})
        .filter((n) => prefix === undefined || n === prefix || n.startsWith(`${prefix}/`))
        .sort();
    });
  }

  /** Deletes the name and everything under `prefix/`. Returns how many were removed. */
  async deletePrefix(prefix: string): Promise<number> {
    requireName(prefix);
    return this.#serial(async () => {
      const file = await this.#read();
      if (!file) return 0;
      const doomed = Object.keys(file.entries).filter(
        (n) => n === prefix || n.startsWith(`${prefix}/`),
      );
      if (doomed.length === 0) return 0;
      for (const n of doomed) delete file.entries[n];
      await this.#write(file);
      return doomed.length;
    });
  }

  /** Removes the file and the keychain key. Used by "delete workspace" and by reset after a lost key. */
  async destroy(): Promise<void> {
    await this.#serial(async () => {
      await rm(this.#file, { force: true });
      await this.#keychain.delete(this.#account);
      this.#key?.fill(0);
      this.#key = null;
    });
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    return this.#lock.run("file", fn);
  }

  #empty(): SecretsFile {
    return { version: FILE_VERSION, workspace_id: this.workspaceId, entries: {} };
  }

  async #read(): Promise<SecretsFile | null> {
    let text: string;
    try {
      text = await readFile(this.#file, "utf8");
    } catch (err) {
      if (errorCode(err) === "ENOENT") return null;
      throw err;
    }
    let parsed: SecretsFile;
    try {
      parsed = fileSchema.parse(JSON.parse(text));
    } catch {
      throw new CorruptSecretsError("not a valid secrets file");
    }
    if (parsed.workspace_id !== this.workspaceId) {
      throw new CorruptSecretsError(
        `belongs to workspace ${parsed.workspace_id}, not ${this.workspaceId}`,
      );
    }
    return parsed;
  }

  async #write(file: SecretsFile): Promise<void> {
    await writeFileAtomic(this.#file, `${JSON.stringify(file, null, 2)}\n`);
  }

  /** The key that sealed existing entries. Never creates one. */
  async #existingKey(): Promise<Buffer> {
    if (this.#key) return this.#key;
    const stored = await this.#keychain.get(this.#account);
    if (stored === null) throw new SecretsLockedError(this.workspaceId, "no key in the keychain");
    this.#key = decodeKey(stored, this.workspaceId);
    return this.#key;
  }

  /** The existing key, or a new one when the workspace has no secrets yet. */
  async #keyForWrite(): Promise<Buffer> {
    if (this.#key) return this.#key;
    const stored = await this.#keychain.get(this.#account);
    if (stored !== null) {
      this.#key = decodeKey(stored, this.workspaceId);
      return this.#key;
    }
    const key = randomBytes(KEY_BYTES);
    await this.#keychain.set(this.#account, key.toString("base64"));
    this.#key = key;
    return key;
  }

  #aad(name: string): Buffer {
    return Buffer.from(JSON.stringify([this.workspaceId, name]), "utf8");
  }

  #seal(key: Buffer, name: string, value: string): Sealed {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(this.#aad(name));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
  }

  #open(key: Buffer, name: string, sealed: Sealed): string {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
      decipher.setAAD(this.#aad(name));
      decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(sealed.data, "base64")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      throw new CorruptSecretsError(`entry ${name} does not open with this workspace's key`);
    }
  }
}

function requireName(name: string): void {
  if (typeof name !== "string" || name.length > MAX_NAME || !NAME.test(name)) {
    throw new Error(`invalid secret name: ${JSON.stringify(name)}`);
  }
}

function decodeKey(stored: string, workspaceId: string): Buffer {
  const key = Buffer.from(stored, "base64");
  if (key.length !== KEY_BYTES || key.toString("base64") !== stored) {
    throw new SecretsLockedError(workspaceId, "the keychain entry is not a valid key");
  }
  return key;
}
