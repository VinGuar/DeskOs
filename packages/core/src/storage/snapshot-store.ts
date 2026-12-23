import { createHash } from "node:crypto";
import type { z } from "zod";
import { CorruptRecordError, JsonStore } from "./json-store.ts";

/**
 * What a connector remembers between calls when it does not fit in a cursor.
 * Each snapshot is a file under a name made from its contents, and a cursor
 * holds that name. So whichever cursor the caller managed to save, the next
 * comparison starts from what that caller really has.
 */
export class SnapshotStore<S extends z.ZodType> {
  readonly #store: JsonStore<S>;

  constructor(dir: string, schema: S) {
    this.#store = new JsonStore(dir, schema);
  }

  /** Null when it is gone or damaged. */
  async load(name: string): Promise<z.output<S> | null> {
    try {
      return (await this.#store.get(name)) ?? null;
    } catch (err) {
      if (err instanceof CorruptRecordError) return null;
      throw err;
    }
  }

  /**
   * Saves a snapshot and drops all but it and the one before, which a caller
   * may still ask for. Equal contents in equal order get the same name.
   */
  async save(snapshot: z.input<S>, before: string | null): Promise<string> {
    const name = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex").slice(0, 32);
    if (name !== before) await this.#store.put(name, snapshot);
    for (const other of await this.#store.ids()) {
      if (other !== name && other !== before) await this.#store.delete(other);
    }
    return name;
  }
}
