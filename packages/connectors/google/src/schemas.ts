import { z } from "zod";
import { pageToken } from "./calendar-cursor.ts";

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

/** A 64-bit number, sent as text. */
export const historyId = z.string().regex(/^\d{1,20}$/);
export const messageId = z.string().regex(/^[\w-]{1,128}$/);
const messageRef = z.object({ id: messageId });

export const messagePageSchema = z.object({
  /** Newest first, as far as Google's guide says. Absent when there are none. */
  messages: z.array(messageRef).default([]),
  nextPageToken: z.string().min(1).optional(),
});
export type MessagePage = z.output<typeof messagePageSchema>;

const changes = z.array(z.object({ message: messageRef })).default([]);
const historyRecordSchema = z.object({
  id: historyId,
  messagesAdded: changes,
  /** Deleted for good. Moving to the trash is a label. */
  messagesDeleted: changes,
  labelsAdded: changes,
  labelsRemoved: changes,
});
export type HistoryRecord = z.output<typeof historyRecordSchema>;

export const historyPageSchema = z.object({
  history: z.array(historyRecordSchema).default([]),
  nextPageToken: z.string().min(1).optional(),
  /** Where the mailbox stands now, not where this page ends. */
  historyId,
});
export type HistoryPage = z.output<typeof historyPageSchema>;

/** One part of a message. Parts hold parts. */
const partSchema = z.object({
  mimeType: z.string().default(""),
  /** Set for attachments only. */
  filename: z.string().default(""),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]),
  body: z
    .object({
      /** The contents are not here and take a request of their own. */
      attachmentId: z.string().optional(),
      size: z.number().optional(),
      /** base64url */
      data: z.string().optional(),
    })
    .default({}),
  get parts(): z.ZodOptional<z.ZodArray<typeof partSchema>> {
    return z.array(partSchema).optional();
  },
});
export type MessagePart = z.output<typeof partSchema>;

export const gmailMessageSchema = z.object({
  id: messageId,
  threadId: z.string().optional(),
  labelIds: z.array(z.string()).default([]),
  snippet: z.string().default(""),
  /** When Gmail got it, in milliseconds, as text. */
  internalDate: z.string().optional(),
  payload: partSchema.optional(),
});
export type GmailMessage = z.output<typeof gmailMessageSchema>;

export const fileId = z.string().regex(/^[\w-]{1,128}$/);
const driveUserSchema = z.object({
  displayName: z.string().optional(),
  /** Not there when the person hides it. */
  emailAddress: z.string().optional(),
});
export type DriveUser = z.output<typeof driveUserSchema>;

const driveFileSchema = z.object({
  id: fileId,
  name: z.string().default(""),
  mimeType: z.string().default(""),
  modifiedTime: z.string().optional(),
  /** Also when a folder above it is in the trash. */
  trashed: z.boolean().default(false),
  webViewLink: z.string().optional(),
  ownedByMe: z.boolean().optional(),
  owners: z.array(driveUserSchema).default([]),
  lastModifyingUser: driveUserSchema.optional(),
  capabilities: z.object({ canDownload: z.boolean().optional() }).default({}),
});
export type DriveFile = z.output<typeof driveFileSchema>;

export const startTokenSchema = z.object({ startPageToken: pageToken });

export const filePageSchema = z.object({
  files: z.array(driveFileSchema).default([]),
  nextPageToken: pageToken.optional(),
});
export type FilePage = z.output<typeof filePageSchema>;

const driveChangeSchema = z.object({
  /** "drive" for a change to a shared drive itself. */
  changeType: z.string().default("file"),
  fileId: fileId.optional(),
  /** Deleted, or no longer shared with the owner. */
  removed: z.boolean().default(false),
  file: driveFileSchema.optional(),
});
export type DriveChange = z.output<typeof driveChangeSchema>;

export const driveChangesSchema = z.object({
  changes: z.array(driveChangeSchema).default([]),
  /** On every page but the last. */
  nextPageToken: pageToken.optional(),
  /** On the last page only: where to go on next time. */
  newStartPageToken: pageToken.optional(),
});
export type DriveChanges = z.output<typeof driveChangesSchema>;
