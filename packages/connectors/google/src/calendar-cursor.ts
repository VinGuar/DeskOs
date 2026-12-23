import { createHash } from "node:crypto";
import { z } from "zod";

/** The host allows 4096 characters. What Google sends has no documented length. */
export const MAX_CALENDARS = 10;
export const MAX_SYNC_TOKEN = 256;
export const MAX_PAGE_TOKEN = 800;

const HASH = /^[\w-]{8}$/;
/** Printable, and nothing JSON would have to escape. */
const TOKEN = /^[!#-[\]-~]+$/;
const syncToken = z.string().max(MAX_SYNC_TOKEN).regex(TOKEN);
export const pageToken = z.string().max(MAX_PAGE_TOKEN).regex(TOKEN);
export const seconds = z.number().int().nonnegative().max(1e11);

const cursorSchema = z.object({
  v: z.literal(1),
  /** Where the round stands. Absent between rounds. */
  at: z
    .object({
      cal: z.string().regex(HASH),
      /** Next page of a listing that did not fit in one call. */
      page: pageToken.optional(),
      /** Set while that listing is a full one: when it began, which fixes its window. */
      full: seconds.optional(),
    })
    .optional(),
  /** By calendar: its sync token, and when the full listing behind it began. */
  seen: z.record(z.string().regex(HASH), z.object({ t: syncToken, s: seconds })),
});
export type CalendarCursor = z.output<typeof cursorSchema>;

export const isSyncToken = (value: string): boolean => syncToken.safeParse(value).success;
export const isPageToken = (value: string): boolean => pageToken.safeParse(value).success;

export function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("base64url").slice(0, 8);
}

/** Null for anything unreadable: starting over repeats events, which ingestion allows. */
export function decodeCursor(text: string | null): CalendarCursor | null {
  if (text === null) return null;
  try {
    return cursorSchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}
