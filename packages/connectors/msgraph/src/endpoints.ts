import { z } from "zod";
import {
  ATTACHMENT_FIELDS,
  attachmentsSchema,
  calendarSchema,
  type DeltaPage,
  EVENT_FIELDS,
  type EventPage,
  eventChangesSchema,
  eventPageSchema,
  eventSchema,
  GRAPH,
  type GraphAttachment,
  type GraphCalendar,
  type GraphEvent,
  type GraphMessage,
  graphLink,
  MESSAGE_FIELDS,
  messagePageSchema,
  messageSchema,
} from "./schemas.ts";

/** What each connector asks for. `offline_access` is what makes a sign-in outlast an hour. */
export const OUTLOOK_MAIL_SCOPES = ["Mail.Read", "offline_access"] as const;
/** What sending takes on top. It allows nothing but sending. Asked for only when the config turns it on. */
export const OUTLOOK_MAIL_WRITE_SCOPES = ["Mail.Send"] as const;
export const OUTLOOK_CALENDAR_SCOPES = ["Calendars.Read", "offline_access"] as const;

/** One GET: where it goes and what comes back. For writing, see `Write`. */
export interface Endpoint<T> {
  /** Always at Graph: the only address a token is ever sent to. */
  readonly url: string;
  /** Stands in for the address in messages: ids and page links are private. */
  readonly label: string;
  /** Values for the `Prefer` header. */
  readonly prefer: readonly string[];
  readonly schema: z.ZodType<T>;
}

/** One POST: what is sent where. Only a client made with `writes` takes it. */
export interface Write {
  /** Always at Graph. */
  readonly url: string;
  readonly label: string;
  /** Plain text. */
  readonly body: string;
}

/** Messages named on one page of a folder's changes. */
export const MESSAGES_PER_PAGE = 50;
/** Events on one page, with all they say. */
export const EVENTS_PER_PAGE = 50;
/** Changes to anything else are not reported. */
const TRACKED = ["subject", "receivedDateTime", "isRead", "isDraft"];

const idSchema = z.object({ id: z.string().min(1) });

const at = (path: string, query: Readonly<Record<string, string>>): string =>
  `${GRAPH}/v1.0${path}?${new URLSearchParams(query)}`;

/** The page size is not kept in a page link, so every request of a round says it again. */
const messages = (url: string): Endpoint<DeltaPage<{ id: string }>> => ({
  url,
  label: "/me/mailFolders/{folder}/messages/delta",
  prefer: [`odata.maxpagesize=${MESSAGES_PER_PAGE}`],
  schema: messagePageSchema,
});

/** From when to when, in milliseconds. */
export interface EventRange {
  readonly from: number;
  readonly to: number;
}
const rangeQuery = ({ from, to }: EventRange) => ({
  startDateTime: new Date(from).toISOString(),
  endDateTime: new Date(to).toISOString(),
});
const AS_TEXT = 'outlook.body-content-type="text"';

const eventChanges = (url: string): Endpoint<DeltaPage<unknown>> => ({
  url,
  label: "/me/calendarView/delta",
  prefer: [`odata.maxpagesize=${EVENTS_PER_PAGE}`],
  schema: eventChangesSchema,
});

const events = (url: string): Endpoint<EventPage> => ({
  url,
  label: "/me/calendarView",
  prefer: [AS_TEXT],
  schema: eventPageSchema,
});

/** Everything DeskOS reads from Microsoft Graph. */
export const endpoints = {
  /** A mail folder, by a well-known name such as `inbox`. */
  mailFolder: (name: string): Endpoint<{ id: string }> => ({
    url: at(`/me/mailFolders/${encodeURIComponent(name)}`, { $select: "id" }),
    label: `/me/mailFolders/${name}`,
    prefer: [],
    schema: idSchema,
  }),

  /** The owner's main calendar. */
  calendar: (): Endpoint<GraphCalendar> => ({
    url: at("/me/calendar", { $select: "id,name,owner" }),
    label: "/me/calendar",
    prefer: [],
    schema: calendarSchema,
  }),

  /** The first page of that calendar's changes. Starts with everything in the range. */
  eventChanges: (range: EventRange): Endpoint<DeltaPage<unknown>> =>
    eventChanges(at("/me/calendarView/delta", rangeQuery(range))),

  /** Goes on from a page's `next` or `delta`. Throws when the link leads anywhere but Graph. */
  moreEventChanges: (link: string): Endpoint<DeltaPage<unknown>> =>
    eventChanges(graphLink.parse(link)),

  /** What is in that calendar in the range, repeating events as single occurrences. */
  events: (range: EventRange): Endpoint<EventPage> =>
    events(
      at("/me/calendarView", {
        ...rangeQuery(range),
        $select: EVENT_FIELDS.join(","),
        $top: String(EVENTS_PER_PAGE),
      }),
    ),

  /** The next page. Throws when the link leads anywhere but Graph. */
  moreEvents: (link: string): Endpoint<EventPage> => events(graphLink.parse(link)),

  /** One event or occurrence. */
  event: (id: string): Endpoint<GraphEvent> => ({
    url: at(`/me/events/${encodeURIComponent(id)}`, { $select: EVENT_FIELDS.join(",") }),
    label: "/me/events/{id}",
    prefer: [AS_TEXT],
    schema: eventSchema,
  }),

  /**
   * The first page of a folder's messages since a moment (in milliseconds),
   * latest first. `folder` is a well-known name. With a start, Graph stops at
   * 5,000 messages.
   */
  messages: (folder: string, since: number): Endpoint<DeltaPage<{ id: string }>> =>
    messages(
      at(`/me/mailFolders/${encodeURIComponent(folder)}/messages/delta`, {
        $select: TRACKED.join(","),
        $filter: `receivedDateTime ge ${new Date(since).toISOString()}`,
        $orderby: "receivedDateTime desc",
      }),
    ),

  /** Goes on from a page's `next` or `delta`. Throws when the link leads anywhere but Graph. */
  moreMessages: (link: string): Endpoint<DeltaPage<{ id: string }>> =>
    messages(graphLink.parse(link)),

  /** One message, wherever it is now. */
  message: (id: string): Endpoint<GraphMessage> => ({
    url: at(`/me/messages/${encodeURIComponent(id)}`, { $select: MESSAGE_FIELDS.join(",") }),
    label: "/me/messages/{id}",
    prefer: [AS_TEXT],
    schema: messageSchema,
  }),

  /** What is attached to a message, without the contents. */
  attachments: (id: string): Endpoint<GraphAttachment[]> => ({
    url: at(`/me/messages/${encodeURIComponent(id)}/attachments`, {
      $select: ATTACHMENT_FIELDS.join(","),
      $top: "100",
    }),
    label: "/me/messages/{id}/attachments",
    prefer: [],
    schema: attachmentsSchema,
  }),
};

/** Everything DeskOS can change at Microsoft. */
export const writes = {
  /** Sends a whole message (headers and text) and puts it in Sent Items. */
  sendMail: (mail: string): Write => ({
    url: `${GRAPH}/v1.0/me/sendMail`,
    label: "/me/sendMail",
    body: Buffer.from(mail).toString("base64"),
  }),
};
