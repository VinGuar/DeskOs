import { z } from "zod";

/** Only the fields DeskOS reads. Everything else is dropped here. Graph sends null for "none". */

export const GRAPH = "https://graph.microsoft.com";
const MAX_LINK = 8192;

/**
 * An address Graph gave for the next page or the next round. Its contents are
 * Microsoft's business, but the token goes there, so it has to be Graph's own.
 */
export const graphLink = z
  .string()
  .max(MAX_LINK)
  .refine(isGraphLink, { message: "not a Graph address" });

function isGraphLink(link: string): boolean {
  if (!URL.canParse(link)) return false;
  const { origin, pathname, username, password } = new URL(link);
  return origin === GRAPH && pathname.startsWith("/v1.0/") && username === "" && password === "";
}

/** One page of a delta query: `next` leads to the following page, `delta` starts the next round. */
export type DeltaPage<T> = { readonly items: T[] } & (
  | { readonly next: string; readonly delta?: never }
  | { readonly delta: string; readonly next?: never }
);

function deltaPage<T>(item: z.ZodType<T>): z.ZodType<DeltaPage<T>> {
  return z
    .object({
      value: z.array(item),
      "@odata.nextLink": graphLink.optional(),
      "@odata.deltaLink": graphLink.optional(),
    })
    .transform((page, ctx): DeltaPage<T> => {
      const { value: items, "@odata.nextLink": next, "@odata.deltaLink": delta } = page;
      if (next !== undefined && delta === undefined) return { items, next };
      if (delta !== undefined && next === undefined) return { items, delta };
      // With neither, a round could not go on or end. Never both, says Microsoft.
      ctx.addIssue({ code: "custom", path: ["@odata.nextLink"], message: "one link expected" });
      return z.NEVER;
    });
}

const text = z.string().nullish();
const personSchema = z
  .object({ emailAddress: z.object({ name: text, address: text }).nullish() })
  .nullish();
const peopleSchema = z.array(personSchema).nullish();

/** At most what fits in an item's source id. */
const id = z.string().min(1).max(500);

/**
 * What a delta query says about a message is used only as "look at this one":
 * a change may hold just some fields, and `@removed` also means moved.
 */
export const messagePageSchema = deltaPage(z.object({ id }));

/** A message read by itself. */
export const messageSchema = z.object({
  id,
  parentFolderId: text,
  conversationId: text,
  internetMessageId: text,
  /** Only for received mail, and only when asked for by name. */
  internetMessageHeaders: z.array(z.object({ name: text, value: text })).nullish(),
  subject: text,
  from: personSchema,
  toRecipients: peopleSchema,
  ccRecipients: peopleSchema,
  replyTo: peopleSchema,
  receivedDateTime: text,
  isDraft: z.boolean().nullish(),
  isRead: z.boolean().nullish(),
  /** False when there are only pictures inside the text. */
  hasAttachments: z.boolean().nullish(),
  bodyPreview: text,
  body: z.object({ contentType: text, content: text }).nullish(),
});
export type GraphMessage = z.output<typeof messageSchema>;
export type GraphPerson = z.output<typeof personSchema>;
export const MESSAGE_FIELDS = Object.keys(messageSchema.shape);

const attachmentSchema = z.object({ name: text, contentType: text, size: z.number().nullish() });
export type GraphAttachment = z.output<typeof attachmentSchema>;
export const ATTACHMENT_FIELDS = Object.keys(attachmentSchema.shape);
export const attachmentsSchema = z
  .object({ value: z.array(attachmentSchema) })
  .transform((page) => page.value);

export const calendarSchema = z.object({
  id: z.string().min(1),
  name: text,
  owner: z.object({ address: text }).nullish(),
});
export type GraphCalendar = z.output<typeof calendarSchema>;

/**
 * A calendar's list of changes is used only as "something is new": Microsoft
 * does not say what it holds of a repeating event, and "removed" also means
 * changed outside the window.
 */
export const eventChangesSchema = deltaPage(z.unknown());

/** Written without an offset, in the zone it names. UTC unless asked otherwise. */
const timeSchema = z.object({ dateTime: text, timeZone: text }).nullish();
export type GraphTime = z.output<typeof timeSchema>;
const responseSchema = z.object({ response: text }).nullish();

/** An occurrence of a repeating event is an event with an id of its own. */
export const eventSchema = z.object({
  id,
  /** Differs between the occurrences of a repeating event. */
  iCalUId: text,
  seriesMasterId: text,
  subject: text,
  body: z.object({ contentType: text, content: text }).nullish(),
  location: z.object({ displayName: text }).nullish(),
  start: timeSchema,
  end: timeSchema,
  isAllDay: z.boolean().nullish(),
  /** Called off by the organizer, but still in the calendar. */
  isCancelled: z.boolean().nullish(),
  isOrganizer: z.boolean().nullish(),
  organizer: personSchema,
  attendees: z
    .array(
      z.object({
        emailAddress: z.object({ name: text, address: text }).nullish(),
        type: text,
        status: responseSchema,
      }),
    )
    .nullish(),
  /** The owner's own answer. */
  responseStatus: responseSchema,
  showAs: text,
  sensitivity: text,
  webLink: text,
  onlineMeeting: z.object({ joinUrl: text }).nullish(),
  onlineMeetingUrl: text,
  lastModifiedDateTime: text,
});
export type GraphEvent = z.output<typeof eventSchema>;
export const EVENT_FIELDS = Object.keys(eventSchema.shape);

const idOnly = z.object({ id });
export interface EventPage {
  readonly events: GraphEvent[];
  /** Ids of events that are there but could not be read. */
  readonly unreadable: string[];
  /** The next page. Absent on the last one. */
  readonly next?: string;
}
/** One odd event must not hold up the calendar. One without an id says nothing at all. */
export const eventPageSchema = z
  .object({ value: z.array(idOnly.loose()), "@odata.nextLink": graphLink.optional() })
  .transform((page): EventPage => {
    const events: GraphEvent[] = [];
    const unreadable: string[] = [];
    for (const raw of page.value) {
      const event = eventSchema.safeParse(raw);
      if (event.success) events.push(event.data);
      else unreadable.push(raw.id);
    }
    const next = page["@odata.nextLink"];
    return { events, unreadable, ...(next === undefined ? {} : { next }) };
  });
