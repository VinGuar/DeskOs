import { z } from "zod";
import { pageToken, seconds } from "./calendar-cursor.ts";
import { historyId, messageId } from "./schemas.ts";

const cursorSchema = z.object({
  v: z.literal(1),
  /** Everything in the mailbox's history up to here is handed over, once `list` is gone. */
  h: historyId,
  /** Set while the first listing goes on: what it covers, and the page it is at. */
  list: z
    .object({
      from: seconds,
      page: pageToken.optional(),
      /** It started over once already. */
      again: z.literal(true).optional(),
      /** A message could not be read, so the listing is not complete and deletes nothing. */
      short: z.literal(true).optional(),
    })
    .optional(),
  /** The last message handed over of that page, or of the change after `h`. */
  done: messageId.optional(),
});
export type GmailCursor = z.output<typeof cursorSchema>;

/** Null for anything unreadable: starting over repeats messages, which ingestion allows. */
export function decodeCursor(text: string | null): GmailCursor | null {
  if (text === null) return null;
  try {
    return cursorSchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}
