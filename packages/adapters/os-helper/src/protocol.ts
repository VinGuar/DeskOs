import { z } from "zod";

/**
 * The JSON-lines protocol between a desk adapter and its helper process:
 * one request per line on the helper's stdin, one answer or event per line
 * on its stdout. Requests carry an id; answers echo it. Events (hotkey
 * presses, display changes) have none. Every helper speaks it the same way.
 */

export type HelperMessage =
  | { readonly type: "ready"; readonly pid: number }
  | { readonly type: "hotkey"; readonly hotkey: number }
  | { readonly type: "displays" }
  | { readonly type: "reply"; readonly id: number; readonly ok: true; readonly value: unknown }
  | {
      readonly type: "reply";
      readonly id: number;
      readonly ok: false;
      readonly error: string;
      /** The helper's own reason, for the adapter to act on: `gone`, `taken`, and so on. */
      readonly code?: string;
      /** The OS's error number, when there is one. */
      readonly native?: number;
    };

const replySchema = z.union([
  z.object({ id: z.number(), ok: z.literal(true), value: z.unknown() }),
  z.object({
    id: z.number(),
    ok: z.literal(false),
    error: z.string(),
    code: z.string().optional(),
    native: z.number().optional(),
  }),
]);

/** One line from the helper, or null for anything else (a runtime's chatter). */
export function parseMessage(line: string): HelperMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const event = (data as { event?: unknown }).event;
  if (event === "ready") {
    const pid = (data as { pid?: unknown }).pid;
    return { type: "ready", pid: typeof pid === "number" ? pid : 0 };
  }
  if (event === "hotkey") {
    const hotkey = (data as { hotkey?: unknown }).hotkey;
    return typeof hotkey === "number" ? { type: "hotkey", hotkey } : null;
  }
  if (event === "displays") return { type: "displays" };
  const reply = replySchema.safeParse(data);
  if (!reply.success) return null;
  const r = reply.data;
  if (r.ok) return { type: "reply", id: r.id, ok: true, value: r.value };
  return {
    type: "reply",
    id: r.id,
    ok: false,
    error: r.error,
    ...(r.code === undefined ? {} : { code: r.code }),
    ...(r.native === undefined ? {} : { native: r.native }),
  };
}

/**
 * A request line. Everything past ASCII is escaped, so the line means the
 * same whatever encoding the helper's input starts in.
 */
export function encodeRequest(
  id: number,
  op: string,
  args: Readonly<Record<string, unknown>>,
): string {
  const json = JSON.stringify({ ...args, id, op });
  return `${json.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
}

/** Splits a stream of text into lines, keeping a partial line for the next chunk. */
export class LineSplitter {
  #partial = "";

  push(chunk: string): string[] {
    const text = this.#partial + chunk;
    const lines = text.split("\n");
    this.#partial = lines.pop() ?? "";
    return lines.map((l) => l.replace(/\r$/, "")).filter((l) => l.trim().length > 0);
  }
}
