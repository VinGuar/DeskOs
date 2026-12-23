import { z } from "zod";
import {
  ATTACHMENT_FIELDS,
  attachmentsSchema,
  type DeltaPage,
  GRAPH,
  type GraphAttachment,
  type GraphMessage,
  graphLink,
  MESSAGE_FIELDS,
  messagePageSchema,
  messageSchema,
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

/** Messages named on one page of a folder's changes. */
export const MESSAGES_PER_PAGE = 50;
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

/** Everything DeskOS asks Microsoft Graph for. */
export const endpoints = {
  /** A mail folder, by a well-known name such as `inbox`. */
  mailFolder: (name: string): Endpoint<{ id: string }> => ({
    url: at(`/me/mailFolders/${encodeURIComponent(name)}`, { $select: "id" }),
    label: `/me/mailFolders/${name}`,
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
    prefer: ['outlook.body-content-type="text"'],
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
