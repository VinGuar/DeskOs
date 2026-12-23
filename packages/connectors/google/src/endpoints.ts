import { z } from "zod";
import {
  type CalendarPage,
  calendarPageSchema,
  type EventPage,
  eventPageSchema,
  type GmailMessage,
  gmailMessageSchema,
  type HistoryPage,
  historyId,
  historyPageSchema,
  type MessagePage,
  messagePageSchema,
} from "./schemas.ts";

const GOOGLE_API = "https://www.googleapis.com";
const GMAIL_API = "https://gmail.googleapis.com";

/** One GET: where it goes and what comes back. Nothing here can write. */
export interface Endpoint<T> {
  /** The only addresses a token is ever sent to. */
  readonly origin: typeof GOOGLE_API | typeof GMAIL_API;
  readonly path: string;
  /** Stands in for `path` in messages, when the path holds something private. */
  readonly label?: string;
  readonly query: Readonly<Record<string, string>>;
  /** The API's name in the Google Cloud console: each has to be turned on there. */
  readonly api: string;
  readonly schema: z.ZodType<T>;
}

const CALENDAR_API = "Google Calendar API";
const MAIL_API = "Gmail API";
/** Google's maximum for the calendar list. */
const CALENDARS_PER_PAGE = "250";
const EVENTS_PER_PAGE = "100";
/** One call of the connector reads one page of messages, each with a request of its own. */
export const MESSAGES_PER_PAGE = 25;
const CHANGES_PER_PAGE = "100";
/** A larger event comes with the owner's own entry only (`attendeesOmitted`). */
const MAX_ATTENDEES = "100";

/** What part of a calendar to list: a time window, or everything changed since a sync token. */
export type EventRange =
  | { readonly from: number; readonly to: number }
  | { readonly syncToken: string };

/** Everything DeskOS asks Google for. Only the fields that are read; others are dropped. */
export const endpoints = {
  primaryCalendar: (): Endpoint<{ id: string }> => ({
    origin: GOOGLE_API,
    path: "/calendar/v3/users/me/calendarList/primary",
    query: {},
    api: CALENDAR_API,
    schema: z.object({ id: z.string().min(1) }),
  }),

  calendars: (page?: string): Endpoint<CalendarPage> => ({
    origin: GOOGLE_API,
    path: "/calendar/v3/users/me/calendarList",
    query: { maxResults: CALENDARS_PER_PAGE, ...(page === undefined ? {} : { pageToken: page }) },
    api: CALENDAR_API,
    schema: calendarPageSchema,
  }),

  /**
   * Repeating events come as their single occurrences, deleted ones as
   * cancelled. Google wants the same settings on every request of a sync, and
   * no time window next to a sync token. Times in milliseconds.
   */
  events: (calendar: string, range: EventRange, page?: string): Endpoint<EventPage> => ({
    origin: GOOGLE_API,
    path: `/calendar/v3/calendars/${encodeURIComponent(calendar)}/events`,
    // A calendar's id is usually somebody's email address.
    label: "/calendar/v3/calendars/{calendar}/events",
    query: {
      singleEvents: "true",
      showDeleted: "true",
      maxAttendees: MAX_ATTENDEES,
      maxResults: EVENTS_PER_PAGE,
      ...("syncToken" in range
        ? { syncToken: range.syncToken }
        : {
            timeMin: new Date(range.from).toISOString(),
            timeMax: new Date(range.to).toISOString(),
          }),
      ...(page === undefined ? {} : { pageToken: page }),
    },
    api: CALENDAR_API,
    schema: eventPageSchema,
  }),

  /** Where the mailbox stands now. The address it also gives is dropped. */
  mailbox: (): Endpoint<{ historyId: string }> => ({
    origin: GMAIL_API,
    path: "/gmail/v1/users/me/profile",
    query: {},
    api: MAIL_API,
    schema: z.object({ historyId }),
  }),

  /** Ids of messages since a moment (in seconds), without spam and trash. */
  messages: (since: number, page?: string): Endpoint<MessagePage> => ({
    origin: GMAIL_API,
    path: "/gmail/v1/users/me/messages",
    query: {
      q: `after:${since}`,
      includeSpamTrash: "false",
      maxResults: String(MESSAGES_PER_PAGE),
      ...(page === undefined ? {} : { pageToken: page }),
    },
    api: MAIL_API,
    schema: messagePageSchema,
  }),

  message: (id: string): Endpoint<GmailMessage> => ({
    origin: GMAIL_API,
    path: `/gmail/v1/users/me/messages/${encodeURIComponent(id)}`,
    label: "/gmail/v1/users/me/messages/{message}",
    query: { format: "full" },
    api: MAIL_API,
    schema: gmailMessageSchema,
  }),

  /** What happened in the mailbox after a history id, oldest first. */
  mailChanges: (after: string, page?: string): Endpoint<HistoryPage> => ({
    origin: GMAIL_API,
    path: "/gmail/v1/users/me/history",
    query: {
      startHistoryId: after,
      maxResults: CHANGES_PER_PAGE,
      ...(page === undefined ? {} : { pageToken: page }),
    },
    api: MAIL_API,
    schema: historyPageSchema,
  }),
};
