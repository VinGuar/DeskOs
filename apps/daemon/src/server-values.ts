import type { SecretSlot } from "@deskos/connector-oauth";
import { ConnectorFailure, KeyedLock } from "@deskos/core";
import { z } from "zod";

export const serverNameSchema = z
  .string()
  .max(100)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be the name of an environment variable, not its value");

/** One line each: that is what the prompt can read. */
export const serverValuesSchema = z.record(
  serverNameSchema,
  z
    .string()
    .min(1)
    .max(8192)
    .regex(/^\P{Cc}+$/u),
);
type Values = z.output<typeof serverValuesSchema>;

/**
 * The environment variables the owner gives a connector's server. The config
 * has their names; the values are sealed together, as one secret.
 */
export class ServerValues {
  /** From the config, in its order. */
  readonly names: readonly string[];
  readonly #slot: SecretSlot;
  readonly #lock = new KeyedLock();

  constructor(names: readonly string[], slot: SecretSlot) {
    this.names = names;
    this.#slot = slot;
  }

  async status(): Promise<{ name: string; is_set: boolean }[]> {
    const stored = await this.#stored();
    return this.names.map((name) => ({ name, is_set: stored.has(name) }));
  }

  /** Every value. Fails, in words for the owner, when one was never given. */
  async all(): Promise<Values> {
    if (this.names.length === 0) return {};
    const stored = await this.#stored();
    const missing = this.names.filter((name) => !stored.has(name));
    if (missing.length > 0) {
      throw new ConnectorFailure(
        "unauthorized",
        `the MCP server needs values that are not set: ${missing.join(", ")}`,
      );
    }
    return Object.fromEntries(stored);
  }

  /** Those not given stay as they are. */
  async set(values: Values): Promise<void> {
    await this.#lock.run("slot", async () => {
      const all = Object.fromEntries([...(await this.#stored()), ...Object.entries(values)]);
      await this.#slot.set(JSON.stringify(all));
    });
  }

  async clear(): Promise<void> {
    await this.#lock.run("slot", () => this.#slot.delete());
  }

  /** Without what the config no longer names. */
  async #stored(): Promise<Map<string, string>> {
    const text = await this.#slot.get();
    if (text === null) return new Map();
    const values = serverValuesSchema.parse(JSON.parse(text));
    return new Map(Object.entries(values).filter(([name]) => this.names.includes(name)));
  }
}
