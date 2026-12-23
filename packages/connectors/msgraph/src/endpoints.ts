import { z } from "zod";
import {
  type DeltaPage,
  GRAPH,
  type GraphMessage,
  graphLink,
  MESSAGE_FIELDS,
  messagePageSchema,
} from "./schemas.ts";

/** What each connector asks for. `offline_access` is what makes a sign-in outlast an hour. */
export const OUTLOOK_MAIL_SCOPES = ["Mail.Read", "offline_access"] as const;
export const OUTLOOK_CALENDAR_SCOPES = ["Calendars.Read", "offline_access"] as const;

/** One GET: where it goes and what comes back. Nothing here can write. */
export interface Endpoint<T> {
  /** Always at Graph: the only address a token is ever sent to. */
  readonly url: string;
  /** Stands in for the address in messages: ids and page links are private. */
  readonly label: string;
  /** Values for the `Prefer` header. */
  readonly prefer: readonly string[];
  readonly schema: z.ZodType<T>;
}

/** Messages come whole, so a page is one request and at most this many bodies. */
export const MESSAGES_PER_PAGE = 50;

const idSchema = z.object({ id: z.string().min(1) });

const at = (path: string, query: Readonly<Record<string, string>>): string =>
  `${GRAPH}/v1.0${path}?${new URLSearchParams(query)}`;

/** These are not kept in a page link, so every request of a round says them again. */
const messages = (url: string): Endpoint<DeltaPage<GraphMessage>> => ({
  url,
  label: "/me/mailFolders/{folder}/messages/delta",
  prefer: [`odata.maxpagesize=${MESSAGES_PER_PAGE}`, 'outlook.body-content-type="text"'],
  schema: messagePageSchema,
});

/** Everything DeskOS asks Microsoft Graph for. */
export const endpoints = {
  /** Whether mail can be read. */
  inbox: (): Endpoint<{ id: string }> => ({
    url: at("/me/mailFolders/inbox", { $select: "id" }),
    label: "/me/mailFolders/inbox",
    prefer: [],
    schema: idSchema,
  }),

  /** Whether the calendar can be read. */
  calendar: (): Endpoint<{ id: string }> => ({
    url: at("/me/calendar", { $select: "id" }),
    label: "/me/calendar",
    prefer: [],
    schema: idSchema,
  }),

  /**
   * The first page of a folder's messages since a moment (in milliseconds),
   * latest first. `folder` is an id or a well-known name such as `inbox`. With
   * a start, Graph stops at 5,000 messages.
   */
  messages: (folder: string, since: number): Endpoint<DeltaPage<GraphMessage>> =>
    messages(
      at(`/me/mailFolders/${encodeURIComponent(folder)}/messages/delta`, {
        $select: MESSAGE_FIELDS.join(","),
        $filter: `receivedDateTime ge ${new Date(since).toISOString()}`,
        $orderby: "receivedDateTime desc",
      }),
    ),

  /** Goes on from a page's `next` or `delta`. Throws when the link leads anywhere but Graph. */
  moreMessages: (link: string): Endpoint<DeltaPage<GraphMessage>> =>
    messages(graphLink.parse(link)),
};
