import { readFile, stat } from "node:fs/promises";
import { ConnectorFailure, errorCode } from "@deskos/core";
import type { CalendarSource } from "./connector.ts";
import { MAX_BYTES, TOO_LARGE } from "./limits.ts";

/** A calendar file on this machine, for example an export or one that another app keeps up to date. */
export class CalendarFile implements CalendarSource {
  readonly #path: string;

  constructor(path: string) {
    this.#path = path;
  }

  async read(signal: AbortSignal): Promise<Uint8Array> {
    try {
      const found = await stat(this.#path);
      // Reading a pipe or a device could wait forever.
      if (!found.isFile()) throw new ConnectorFailure("error", "the calendar path is not a file");
      if (found.size > MAX_BYTES) throw new ConnectorFailure("error", TOO_LARGE);
      return await readFile(this.#path, { signal });
    } catch (err) {
      signal.throwIfAborted();
      if (ConnectorFailure.is(err)) throw err;
      const code = errorCode(err);
      throw new ConnectorFailure(
        "error",
        code === "ENOENT"
          ? "the calendar file is not there"
          : `could not read the calendar file${code === "" ? "" : ` (${code})`}`,
      );
    }
  }
}
