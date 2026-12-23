import { z } from "zod";

/** Only the fields DeskOS reads. Everything else is dropped here. */

const calendarSchema = z.object({
  id: z.string().min(1),
  summary: z.string().optional(),
  /** The owner's own name for it. */
  summaryOverride: z.string().optional(),
  /** Ticked in Google Calendar. */
  selected: z.boolean().optional(),
  hidden: z.boolean().optional(),
  deleted: z.boolean().optional(),
  primary: z.boolean().optional(),
  accessRole: z.string().optional(),
});
export type GoogleCalendar = z.output<typeof calendarSchema>;

export const calendarPageSchema = z.object({
  items: z.array(calendarSchema).default([]),
  nextPageToken: z.string().min(1).optional(),
});
export type CalendarPage = z.output<typeof calendarPageSchema>;

/** `date` for a whole day, `dateTime` otherwise. */
const timeSchema = z.object({
  date: z.string().optional(),
  dateTime: z.string().optional(),
  timeZone: z.string().optional(),
});

const personSchema = z.object({
  email: z.string().optional(),
  displayName: z.string().optional(),
  self: z.boolean().optional(),
});

const eventSchema = z.object({
  id: z.string().min(1),
  /** The same across calendars and providers, and for all occurrences of a series. */
  iCalUID: z.string().optional(),
  recurringEventId: z.string().optional(),
  status: z.string().optional(),
  eventType: z.string().optional(),
  summary: z.string().optional(),
  /** Can hold HTML. */
  description: z.string().optional(),
  location: z.string().optional(),
  start: timeSchema.optional(),
  /** The first moment after the event. */
  end: timeSchema.optional(),
  organizer: personSchema.optional(),
  attendees: z
    .array(
      personSchema.extend({
        responseStatus: z.string().optional(),
        /** A room or a device, not a person. */
        resource: z.boolean().optional(),
      }),
    )
    .optional(),
  attendeesOmitted: z.boolean().optional(),
  visibility: z.string().optional(),
  /** "transparent": does not block time. */
  transparency: z.string().optional(),
  htmlLink: z.string().optional(),
  hangoutLink: z.string().optional(),
  updated: z.string().optional(),
});
export type GoogleEvent = z.output<typeof eventSchema>;

export const eventPageSchema = z.object({
  items: z.array(eventSchema).default([]),
  /** On every page but the last. */
  nextPageToken: z.string().min(1).optional(),
  /** On the last page only. */
  nextSyncToken: z.string().min(1).optional(),
});
export type EventPage = z.output<typeof eventPageSchema>;
