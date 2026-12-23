import { z } from "zod";
import { graphLink } from "./schemas.ts";

/** Kept in a file that the cursor names, like the mail connector's (`outlook-state.ts`). */
export const calendarStateSchema = z.object({
  v: z.literal(1),
  /** Epoch ms when the current window was set. */
  began: z.number().int().nonnegative(),
  /**
   * `idle`: between rounds. `changes`: asking whether anything is new. `list`:
   * going through the window. `missing`: looking up events that were not in it.
   */
  stage: z.enum(["idle", "changes", "list", "missing"]),
  /** Where the list of changes goes on. Without one, a round starts a new window. */
  changes: graphLink.optional(),
  /** Something is new, so this round goes through the window. */
  dirty: z.boolean(),
  /** The next page of the window. */
  page: graphLink.optional(),
  /** A link has ended once already in this round. */
  again: z.boolean(),
  /** Ids on the pages so far. */
  found: z.array(z.string()),
  /** Ids still to look up. */
  missing: z.array(z.string()),
  /** What was handed over: id, a fingerprint, and when it ends in epoch ms (null: unknown). */
  known: z.array(z.tuple([z.string(), z.string(), z.number().nullable()])),
});
export type CalendarState = z.output<typeof calendarStateSchema>;

export const newCalendarState = (): CalendarState => ({
  v: 1,
  began: 0,
  stage: "idle",
  dirty: false,
  again: false,
  found: [],
  missing: [],
  known: [],
});
