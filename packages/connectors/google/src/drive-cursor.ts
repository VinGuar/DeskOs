import { z } from "zod";
import { pageToken, seconds } from "./calendar-cursor.ts";
import { fileId } from "./schemas.ts";

const cursorSchema = z.object({
  v: z.literal(1),
  /** The page of changes to read next, once `list` is gone. */
  t: pageToken,
  /** No changes were read since the last full listing. */
  fresh: z.literal(true).optional(),
  /** Set while the first listing goes on: what it covers, and the page it is at. */
  list: z
    .object({
      from: seconds,
      page: pageToken.optional(),
      /** It started over once already. */
      again: z.literal(true).optional(),
    })
    .optional(),
  /**
   * Cursors before the 2026-12-23 review: the last file handled of that page.
   * Read, never written: a page read again can be in another order.
   */
  done: fileId.optional(),
  /** What was handed over of that page, as `handedKey` gives it. */
  handed: z
    .array(z.string().regex(/^[\w-]{8}$/))
    .max(200)
    .optional(),
});
export type DriveCursor = z.output<typeof cursorSchema>;

/** Null for anything unreadable: starting over repeats documents, which ingestion allows. */
export function decodeCursor(text: string | null): DriveCursor | null {
  if (text === null) return null;
  try {
    return cursorSchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}
