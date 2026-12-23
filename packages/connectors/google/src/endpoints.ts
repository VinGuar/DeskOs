import { z } from "zod";

export const GOOGLE_API = "https://www.googleapis.com";

export interface Endpoint<T> {
  /** Under `GOOGLE_API`. */
  readonly path: string;
  /** The API's name in the Google Cloud console: each has to be turned on there. */
  readonly api: string;
  readonly schema: z.ZodType<T>;
}

/** Everything DeskOS asks Google for. Only the fields that are read; others are dropped. */
export const endpoints = {
  primaryCalendar: (): Endpoint<{ id: string }> => ({
    path: "/calendar/v3/users/me/calendarList/primary",
    api: "Google Calendar API",
    schema: z.object({ id: z.string().min(1) }),
  }),
};
