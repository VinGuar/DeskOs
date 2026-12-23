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
  /** The last file handled of that page. */
  done: fileId.optional(),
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
