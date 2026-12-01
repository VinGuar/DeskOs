import type { Keychain } from "@deskos/core";

export interface FakeKeychainCall {
  op: "get" | "set" | "delete";
  account: string;
}

/**
 * In-memory stand-in for the OS keychain (SPEC 10.4). Records every call
 * (accounts only, never values). `locked = true` makes every call reject,
 * the way a locked keychain or a denied access prompt does.
 */
export class FakeKeychain implements Keychain {
  readonly calls: FakeKeychainCall[] = [];
  readonly #entries = new Map<string, string>();
  locked = false;

  async get(account: string): Promise<string | null> {
    this.#enter("get", account);
    return this.#entries.get(account) ?? null;
  }

  async set(account: string, value: string): Promise<void> {
    this.#enter("set", account);
    this.#entries.set(account, value);
  }

  async delete(account: string): Promise<boolean> {
    this.#enter("delete", account);
    return this.#entries.delete(account);
  }

  /** Accounts currently stored, sorted. */
  accounts(): string[] {
    return [...this.#entries.keys()].sort();
  }

  /** Direct access for tests that simulate tampering or a lost entry. */
  peek(account: string): string | undefined {
    return this.#entries.get(account);
  }

  poke(account: string, value: string | undefined): void {
    if (value === undefined) this.#entries.delete(account);
    else this.#entries.set(account, value);
  }

  #enter(op: FakeKeychainCall["op"], account: string): void {
    this.calls.push({ op, account });
    if (this.locked) throw new Error("keychain is locked");
  }
}
