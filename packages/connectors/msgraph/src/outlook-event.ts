import { htmlToText, mailPeople } from "@deskos/connector-mail";
import { cutText, type RawItem, shortLine, tidyText } from "@deskos/core";
import type { GraphCalendar, GraphEvent, GraphTime } from "./schemas.ts";

const MAX_TEXT = 20_000;
const MAX_ATTENDEES = 100;
const MAX_LINK = 4000;

/** `date` for a whole day, `dateTime` otherwise. Neither when Graph's time makes no sense. */
interface EventTime {
  date?: string;
  dateTime?: string;
}

interface EventPerson {
  email?: string;
  displayName?: string;
  /** The owner of the calendar. */
  self?: true;
}

/** The field names of Google Calendar, so that a reader needs one mapping for both. */
export interface OutlookEvent {
  id: string;
  /** Unlike Google's, it differs between the occurrences of a repeating event. */
  iCalUID?: string;
  recurringEventId?: string;
  status: "confirmed" | "tentative";
  summary?: string;
  description?: string;
  location?: string;
  start?: EventTime;
  /** The first moment after the event. */
  end?: EventTime;
  organizer?: EventPerson;
  attendees?: (EventPerson & { responseStatus?: string; resource?: true })[];
  attendeesOmitted?: true;
  visibility?: "private" | "confidential";
  /** Does not block time. */
  transparency?: "transparent";
  htmlLink?: string;
  hangoutLink?: string;
  updated?: string;
}

const from = (calendar: GraphCalendar) => ({
  id: calendar.id,
  name: shortLine(calendar.name ?? "") || "Calendar",
  primary: true,
});

const base = (id: string) => ({ source_id: `event:${id}`, kind: "calendar.event" });

/** An event that is deleted or was called off. What it said is not repeated. */
export function cancelledItem(id: string, calendar: GraphCalendar): RawItem {
  return { ...base(id), data: { id, status: "cancelled", calendar: from(calendar) } };
}

export function toItem(event: GraphEvent, calendar: GraphCalendar): RawItem {
  if (event.isCancelled) return cancelledItem(event.id, calendar);
  const data = readEvent(event, calendar);
  const at = data.start?.dateTime;
  return {
    ...base(event.id),
    // Whole-day events have a date and no moment.
    ...(at === undefined ? {} : { occurred_at: at }),
    data: { ...data, calendar: from(calendar) },
    // What somebody wrote, deleted after the retention period (SPEC 9.8).
    raw: ["description"],
  };
}

/** Epoch ms, for whole days the UTC midnight. Null when Graph's time makes no sense. */
export function instantOf(time: GraphTime): number | null {
  // Graph writes seven digits after the seconds, and no offset. DeskOS never asks for a zone.
  const [, text] =
    /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?Z?$/.exec(time?.dateTime ?? "") ?? [];
  if (text === undefined || time?.timeZone?.toUpperCase() !== "UTC") return null;
  const at = Date.parse(`${text}Z`);
  return Number.isNaN(at) ? null : at;
}

function readEvent(event: GraphEvent, calendar: GraphCalendar): OutlookEvent {
  const owner = calendar.owner?.address?.toLowerCase();
  const start = timeOf(event.start, event.isAllDay);
  const end = timeOf(event.end, event.isAllDay);
  const organizer = person(event.organizer?.emailAddress);
  const summary = shortLine(event.subject ?? "");
  const description = textOf(event);
  const location = shortLine(event.location?.displayName ?? "");
  const htmlLink = webLink(event.webLink);
  const hangoutLink = webLink(event.onlineMeeting?.joinUrl) ?? webLink(event.onlineMeetingUrl);
  const updated = Date.parse(event.lastModifiedDateTime ?? "");
  const attendees = (event.attendees ?? []).map((a) => {
    const who = person(a.emailAddress);
    const self = owner !== undefined && who.email?.toLowerCase() === owner;
    // The event's own field is where Graph keeps the owner's answer.
    const answer = (self ? event.responseStatus?.response : null) ?? a.status?.response;
    const responseStatus = ANSWERS.get(answer ?? "");
    return {
      ...who,
      ...(self ? { self: true as const } : {}),
      ...(responseStatus === undefined ? {} : { responseStatus }),
      ...(a.type === "resource" ? { resource: true as const } : {}),
    };
  });
  // As with Google: of a long list only the owner is kept, and the event says so.
  const tooMany = attendees.length > MAX_ATTENDEES;
  const kept = tooMany ? attendees.filter((a) => a.self) : attendees;
  return {
    id: event.id,
    ...(event.iCalUId ? { iCalUID: event.iCalUId } : {}),
    ...(event.seriesMasterId ? { recurringEventId: event.seriesMasterId } : {}),
    status: event.showAs === "tentative" ? "tentative" : "confirmed",
    ...(summary ? { summary } : {}),
    ...(description ? { description } : {}),
    ...(location ? { location } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(organizer.email || organizer.displayName
      ? { organizer: { ...organizer, ...(event.isOrganizer ? { self: true as const } : {}) } }
      : {}),
    ...(kept.length > 0 ? { attendees: kept } : {}),
    ...(tooMany ? { attendeesOmitted: true as const } : {}),
    ...visibilityOf(event.sensitivity),
    ...(event.showAs === "free" ? { transparency: "transparent" as const } : {}),
    ...(htmlLink ? { htmlLink } : {}),
    ...(hangoutLink ? { hangoutLink } : {}),
    ...(Number.isNaN(updated) ? {} : { updated: new Date(updated).toISOString() }),
  };
}

function timeOf(time: GraphTime, wholeDay: boolean | null | undefined): EventTime | undefined {
  const at = instantOf(time);
  if (at === null) return undefined;
  const text = new Date(at).toISOString();
  return wholeDay ? { date: text.slice(0, 10) } : { dateTime: text };
}

function textOf(event: GraphEvent): string {
  const content = event.body?.content ?? "";
  // Asked for as text, but nothing promises it for every event.
  const isHtml = event.body?.contentType?.toLowerCase() === "html";
  return cutText(isHtml ? htmlToText(content) : tidyText(content), MAX_TEXT);
}

/** Under the same rules as people in mail. A name alone is kept: rooms can have no address. */
function person(
  known:
    | { name?: string | null | undefined; address?: string | null | undefined }
    | null
    | undefined,
): EventPerson {
  const name = known?.name ?? "";
  const [found] = mailPeople([{ email: known?.address ?? "", name }]).list;
  const displayName = found ? found.name : shortLine(name);
  return { ...(found ? { email: found.email } : {}), ...(displayName ? { displayName } : {}) };
}

const ANSWERS: ReadonlyMap<string, string> = new Map([
  ["accepted", "accepted"],
  ["organizer", "accepted"],
  ["declined", "declined"],
  ["tentativelyAccepted", "tentative"],
  ["notResponded", "needsAction"],
  ["none", "needsAction"],
]);

function visibilityOf(sensitivity: string | null | undefined): Pick<OutlookEvent, "visibility"> {
  if (sensitivity === "confidential") return { visibility: "confidential" };
  return sensitivity === "private" || sensitivity === "personal" ? { visibility: "private" } : {};
}

function webLink(link: string | null | undefined): string | undefined {
  return link && link.length <= MAX_LINK && /^https?:\/\//i.test(link) && URL.canParse(link)
    ? link
    : undefined;
}
