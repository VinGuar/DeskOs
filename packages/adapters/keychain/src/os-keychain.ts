import type { Keychain } from "@deskos/core";
import type { AsyncEntry } from "@napi-rs/keyring";

export const DEFAULT_KEYCHAIN_SERVICE = "deskos";

type Binding = typeof import("@napi-rs/keyring");
let binding: Promise<Binding> | null = null;

/**
 * Loads the native module on first use, so a missing or broken binary is a
 * rejected keychain call the daemon can report, not a crash at import.
 */
function loadBinding(): Promise<Binding> {
  binding ??= import("@napi-rs/keyring");
  return binding;
}

export interface OsKeychainOptions {
  /** Keychain service name. Tests use a random one so they never touch real entries. */
  service?: string;
}

/** A keychain call failed. Carries the account, never the value. */
export class KeychainError extends Error {
  readonly op: "get" | "set" | "delete";
  readonly account: string;
  constructor(op: "get" | "set" | "delete", account: string, cause: unknown) {
    super(`keychain ${op} failed for ${account}: ${message(cause)}`);
    this.name = "KeychainError";
    this.op = op;
    this.account = account;
  }
}

/**
 * The OS credential store: macOS Keychain, Windows Credential Manager, or the
 * Linux Secret Service, through `@napi-rs/keyring`. See DECISIONS.md
 * "Connectors and secrets (M1-T06)".
 */
export class OsKeychain implements Keychain {
  readonly service: string;

  constructor(opts: OsKeychainOptions = {}) {
    const service = opts.service ?? DEFAULT_KEYCHAIN_SERVICE;
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(service)) {
      throw new Error(`invalid keychain service name: ${JSON.stringify(service)}`);
    }
    this.service = service;
  }

  async get(account: string): Promise<string | null> {
    const entry = await this.#entry("get", account);
    try {
      return (await entry.getPassword()) ?? null;
    } catch (err) {
      throw new KeychainError("get", account, err);
    }
  }

  async set(account: string, value: string): Promise<void> {
    const entry = await this.#entry("set", account);
    try {
      await entry.setPassword(value);
    } catch (err) {
      throw new KeychainError("set", account, err);
    }
  }

  async delete(account: string): Promise<boolean> {
    const entry = await this.#entry("delete", account);
    try {
      return await entry.deleteCredential();
    } catch (err) {
      throw new KeychainError("delete", account, err);
    }
  }

  async #entry(op: "get" | "set" | "delete", account: string): Promise<AsyncEntry> {
    if (account.length === 0 || account.length > 200) {
      throw new Error("keychain account must be 1 to 200 characters");
    }
    try {
      const { AsyncEntry } = await loadBinding();
      return new AsyncEntry(this.service, account);
    } catch (err) {
      throw new KeychainError(op, account, err);
    }
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}
