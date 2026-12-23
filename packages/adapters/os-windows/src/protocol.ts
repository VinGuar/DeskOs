import { z } from "zod";

/**
 * The JSON-lines protocol between the adapter and helper.cs: one request
 * per line on the helper's stdin, one answer or event per line on its
 * stdout. Requests carry an id; answers echo it. Events (hotkey presses,
 * display changes) have none.
 */

const rect = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type RawRect = z.output<typeof rect>;

export const rawMonitorSchema = z.object({
  id: z.string().min(1),
  primary: z.boolean(),
  bounds: rect,
  workArea: rect,
  dpi: z.number().positive(),
});
export type RawMonitor = z.output<typeof rawMonitorSchema>;

/** A visible top-level window, as Win32 sees it. desk.ts decides which are app windows. */
export const rawWindowSchema = z.object({
  hwnd: z.number().int().positive(),
  title: z.string(),
  className: z.string(),
  style: z.number(),
  exStyle: z.number(),
  owned: z.boolean(),
  cloaked: z.boolean(),
  minimized: z.boolean(),
  maximized: z.boolean(),
  pid: z.number().int().nonnegative(),
  process: z.string().optional(),
  exe: z.string().optional(),
  aumid: z.string().optional(),
  rect,
  monitor: z.string(),
  folder: z.string().optional(),
});
export type RawWindow = z.output<typeof rawWindowSchema>;

/** A Start menu entry: what it is called, the id to launch it by, its .exe when known. */
export const rawAppSchema = z.object({
  name: z.string().min(1),
  id: z.string().min(1),
  exe: z.string().optional(),
});
export type RawApp = z.output<typeof rawAppSchema>;

export const defaultBrowserSchema = z.object({
  progId: z.string().nullable(),
  command: z.string().nullable(),
});
export type DefaultBrowser = z.output<typeof defaultBrowserSchema>;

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
      readonly code?: string;
      readonly win32?: number;
    };

const replySchema = z.union([
  z.object({ id: z.number(), ok: z.literal(true), value: z.unknown() }),
  z.object({
    id: z.number(),
    ok: z.literal(false),
    error: z.string(),
    code: z.string().optional(),
    win32: z.number().optional(),
  }),
]);

/** One line from the helper, or null for anything else (PowerShell noise). */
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
    ...(r.win32 === undefined ? {} : { win32: r.win32 }),
  };
}

/**
 * A request line. Everything past ASCII is escaped, so the line means the
 * same whatever code page the helper's console starts in.
 */
export function encodeRequest(
  id: number,
  op: string,
  args: Readonly<Record<string, unknown>>,
): string {
  const json = JSON.stringify({ ...args, id, op });
  return `${json.replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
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
