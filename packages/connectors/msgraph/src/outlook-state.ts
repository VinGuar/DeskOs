import { z } from "zod";
import { graphLink } from "./schemas.ts";

/** The folders that are followed, in the order they are read. Graph has no list of changes for all mail. */
export const FOLLOWED = ["inbox", "sentitems", "archive"] as const;
export type Followed = (typeof FOLLOWED)[number];

/** Links are too long for a cursor, so this is kept in a file and the cursor names it. */
export const stateSchema = z.object({
  v: z.literal(1),
  /** Where each folder goes on. Without one it is listed from the start. */
  links: z.object({
    inbox: graphLink.optional(),
    sentitems: graphLink.optional(),
    archive: graphLink.optional(),
  }),
  /** Folders still to read in this round, the current one first. */
  todo: z.array(z.enum(FOLLOWED)),
  /** The current folder started over once already in this round. */
  again: z.boolean(),
  /** Messages the pages so far named and nobody read yet. */
  left: z.array(z.string().min(1)),
});
export type OutlookState = z.output<typeof stateSchema>;

const cursorSchema = z.object({ v: z.literal(1), seen: z.string().regex(/^[0-9a-f]{32}$/) });

/** The name of the state, null for anything unreadable. */
export function decodeCursor(text: string | null): string | null {
  if (text === null) return null;
  try {
    return cursorSchema.safeParse(JSON.parse(text)).data?.seen ?? null;
  } catch {
    return null;
  }
}
