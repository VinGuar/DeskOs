import { createHash } from "node:crypto";
import { Budget, BudgetSpent, DAY, expand, parseRule, type Rule } from "./recurrence.ts";
import {
  all,
  type Component,
  first,
  type Property,
  parseCalendars,
  unescapeText,
} from "./syntax.ts";
import {
  ianaZone,
  type Moment,
  parseMoment,
  toInstant,
  toWall,
  UTC,
  type Zone,
  Zones,
} from "./zones.ts";

/** Which events to read, in epoch ms: those that happen at least partly in it. */
export interface IcsWindow {
  readonly from: number;
  /** Not included. */
  readonly to: number;
  /** IANA name, for times that name no zone. */
  readonly timeZone: string;
}

export interface IcsTime {
  /** `2026-12-23`, for whole days. */
  date?: string;
  /** With an offset. */
  dateTime?: string;
  timeZone?: string;
}

export interface IcsPerson {
  email?: string;
  displayName?: string;
}

/** The field names of Google Calendar, so that a reader needs one mapping for both. */
export interface IcsEvent {
  /** The same every time the file is read, also after the event was moved. */
  id: string;
  iCalUID: string;
  /** Occurrences of a repeating event only. */
  recurringEventId?: string;
  status: "confirmed" | "tentative";
  summary?: string;
  description?: string;
  location?: string;
  start: IcsTime;
  /** The first moment after the event. */
  end: IcsTime;
  organizer?: IcsPerson;
  attendees?: (IcsPerson & { responseStatus?: string; resource?: boolean })[];
  attendeesOmitted?: true;
  visibility?: "private" | "confidential";
  transparency?: "transparent";
  htmlLink?: string;
  hangoutLink?: string;
  updated?: string;
}

export interface IcsCalendar {
  /** What the calendar calls itself. */
  name?: string;
  /** In order of time. Repeating events come as single occurrences. */
  events: IcsEvent[];
  /** Events left out because their times make no sense. */
  unreadable: number;
  /** Repeating events of which only the first occurrence is known: rules DeskOS cannot follow. */
  unrepeated: number;
  /** Occurrences left out because there are too many, the latest ones. */
  leftOut: number;
  /** Zones the file does not explain, ten at most. Their times were read in the calendar's own. */
  unknownZones: string[];
  /**
   * UIDs of the events behind `unreadable` and `unrepeated`: what is missing of
   * them may still exist. An empty one stands for an event without a UID.
   */
  doubtful: Set<string>;
}

const MAX_OCCURRENCES = 5000;
const MAX_ATTENDEES = 100;
/** Every occurrence of an event carries its texts, so a long one counts up to 5000 times. */
const MAX_TEXT = 20_000;
const MAX_SHORT_TEXT = 1000;
const MAX_LINK = 4000;
const MAX_UID = 255;
/** Starts the UIDs made here. */
export const MADE_UP = "deskos-";
/** Days looked at for all repeating events of a file together. A second or so. */
const MAX_STEPS = 1_000_000;
/**
 * Of those, for one series. One that needs more counts as one DeskOS could not
 * repeat, so a single invitation cannot cost the owner the whole calendar.
 */
const MAX_SERIES_STEPS = 200_000;

/**
 * Reads the events of an iCalendar file. Throws `IcsError` when the file as a
 * whole is not usable; a single bad event is counted and left out.
 */
export function readIcs(bytes: Uint8Array, window: IcsWindow): IcsCalendar {
  const budget = new Budget(MAX_STEPS);
  const result: IcsCalendar = {
    events: [],
    unreadable: 0,
    unrepeated: 0,
    leftOut: 0,
    unknownZones: [],
    doubtful: new Set(),
  };
  const found: Occurrence[] = [];
  const unknown = new Set<string>();
  for (const calendar of parseCalendars(bytes)) {
    const name = text(calendar, "X-WR-CALNAME") ?? text(calendar, "NAME");
    if (name !== undefined) result.name ??= name;
    const zones = new Zones(calendar, budget);
    const own = first(calendar, "X-WR-TIMEZONE")?.value.trim();
    const floating = (own ? zones.find(own) : null) ?? ianaZone(window.timeZone);
    for (const series of seriesOf(calendar, zones, floating, result)) {
      for (const one of occurrences(series, zones, floating, window, budget, result)) {
        found.push(one);
      }
    }
    for (const id of zones.unknown) unknown.add(id);
  }
  found.sort((a, b) => a.start - b.start);
  result.leftOut = Math.max(0, found.length - MAX_OCCURRENCES);
  result.events = found.slice(0, MAX_OCCURRENCES).map(toEvent);
  result.unknownZones = [...unknown].slice(0, 10).map((id) => id.slice(0, 100));
  return result;
}

/** One VEVENT with its times read. */
interface Entry {
  readonly component: Component;
  readonly uid: string;
  readonly start: Moment;
  readonly zone: Zone;
  readonly endZone: Zone;
  /** Exact, in ms. */
  readonly duration: number;
  /** For a changed occurrence: which one, as `keyOf` writes it. */
  readonly replaces?: string;
}

interface Series {
  main?: Entry;
  /** Changed occurrences, by the one they replace. */
  readonly changed: Map<string, Entry>;
}

interface Occurrence {
  readonly entry: Entry;
  /** Instant of a timed event; the UTC midnight of a whole day. */
  readonly start: number;
  /** The original start, for the id. Undefined for an event that happens once. */
  readonly key?: string;
}

/** The events of a calendar by UID. When a file holds two versions of one, the newer counts. */
function seriesOf(
  calendar: Component,
  zones: Zones,
  floating: Zone,
  result: IcsCalendar,
): Iterable<Series> {
  const series = new Map<string, Series>();
  for (const component of calendar.children) {
    if (component.name !== "VEVENT") continue;
    const entry = readEntry(component, zones, floating);
    if (!entry) {
      result.unreadable++;
      result.doubtful.add(uidOf(component) ?? "");
      continue;
    }
    let one = series.get(entry.uid);
    if (!one) {
      one = { changed: new Map() };
      series.set(entry.uid, one);
    }
    if (entry.replaces === undefined) {
      if (isNewer(entry, one.main)) one.main = entry;
    } else if (isNewer(entry, one.changed.get(entry.replaces))) {
      one.changed.set(entry.replaces, entry);
    }
  }
  return series.values();
}

function isNewer(entry: Entry, than: Entry | undefined): boolean {
  if (!than) return true;
  const sequence = (e: Entry): number => Number(first(e.component, "SEQUENCE")?.value) || 0;
  const stamp = (e: Entry): number =>
    parseMoment(first(e.component, "DTSTAMP")?.value ?? "")?.wall ?? 0;
  return (sequence(entry) - sequence(than) || stamp(entry) - stamp(than)) >= 0;
}

function readEntry(component: Component, zones: Zones, floating: Zone): Entry | null {
  const startProperty = first(component, "DTSTART");
  const start = startProperty && parseMoment(startProperty.value);
  if (!startProperty || !start) return null;
  const zone = zoneOf(startProperty, start, zones, floating);
  const endProperty = first(component, "DTEND");
  const end = endProperty && parseMoment(endProperty.value);
  // An end that cannot be read, or of the other kind, says nothing.
  const endZone =
    endProperty && end?.kind === "time" ? zoneOf(endProperty, end, zones, floating) : zone;
  let duration = start.kind === "date" ? DAY : 0;
  if (end && end.kind === start.kind) {
    duration =
      start.kind === "date"
        ? end.wall - start.wall
        : toInstant(end.wall, endZone) - toInstant(start.wall, zone);
  } else {
    duration = parseDuration(first(component, "DURATION")?.value) ?? duration;
  }
  // A whole-day event lasts whole days, at least one.
  if (start.kind === "date") duration = Math.max(DAY, Math.floor(duration / DAY) * DAY);
  const recurrence = first(component, "RECURRENCE-ID");
  const original = recurrence && parseMoment(recurrence.value);
  if (recurrence && !original) return null;
  const uid = uidOf(component) ?? madeUpUid(component);
  return {
    component,
    uid,
    start,
    zone,
    endZone,
    duration: Math.max(0, duration),
    ...(recurrence &&
      original && { replaces: keyOf(original, zoneOf(recurrence, original, zones, floating)) }),
  };
}

const zoneOf = (property: Property, moment: Moment, zones: Zones, floating: Zone): Zone =>
  moment.kind === "date" || moment.utc ? UTC : zones.of(property, floating);

/** Undefined when the event has none. */
function uidOf(component: Component): string | undefined {
  const uid = first(component, "UID")?.value.trim() ?? "";
  if (uid === "") return undefined;
  return uid.length <= MAX_UID ? uid : MADE_UP + digest(uid);
}

const digest = (value: string): string =>
  createHash("sha256").update(value).digest("hex").slice(0, 32);

/** Required by the standard, and still missing in some files. */
const madeUpUid = (component: Component): string => {
  const parts = ["DTSTART", "SUMMARY", "LOCATION"].map((name) => first(component, name)?.value);
  return MADE_UP + digest(JSON.stringify(parts));
};

/** Names one occurrence: its day, or its moment in UTC, as in Google's ids. */
const keyOf = (moment: Moment, zone: Zone): string =>
  moment.kind === "date" ? compact(moment.wall).slice(0, 8) : compact(toInstant(moment.wall, zone));

const compact = (instant: number): string =>
  new Date(instant).toISOString().replace(/[-:]|\.\d+/g, "");

function* occurrences(
  { main, changed }: Series,
  zones: Zones,
  floating: Zone,
  window: IcsWindow,
  budget: Budget,
  result: IcsCalendar,
): Iterable<Occurrence> {
  const isIn = (entry: Entry, start: number): boolean => {
    // Whole days have no zone of their own: they are the owner's days.
    const at = entry.start.kind === "date" ? toInstant(start, floating) : start;
    return at < window.to && (at >= window.from || at + entry.duration > window.from);
  };
  const isOff = (entry: Entry): boolean =>
    first(entry.component, "STATUS")?.value.trim().toUpperCase() === "CANCELLED";
  for (const [key, entry] of changed) {
    const start = startOf(entry, entry.start.wall);
    if (!isOff(entry) && isIn(entry, start)) yield { entry, start, key };
  }
  if (!main || isOff(main)) return;
  const { component, start, zone } = main;
  const ruleText = first(component, "RRULE")?.value;
  const extra = moments(component, "RDATE", zones, floating);
  if (ruleText === undefined && extra.length === 0) {
    // Its only occurrence can still have a changed version, which then counts.
    const at = startOf(main, start.wall);
    if (!changed.has(keyOf(start, zone)) && isIn(main, at)) yield { entry: main, start: at };
    return;
  }
  const rule = ruleText === undefined ? null : parseRule(ruleText);
  const until = rule ? untilOf(rule, main) : undefined;
  if (ruleText !== undefined && (!rule || until === null)) {
    result.unrepeated++;
    result.doubtful.add(main.uid);
  }
  let walls = new Set([start.wall]);
  if (rule && until !== null) {
    // Two days wider than the window, so that no zone can matter. What repeats
    // while it lasts for years is a mistake, and not worth going back that far.
    const span = {
      from: window.from - Math.min(main.duration, 366 * DAY) - 2 * DAY,
      to: window.to + 2 * DAY,
    };
    try {
      for (const wall of expand(rule, start.wall, until, span, budget.part(MAX_SERIES_STEPS))) {
        walls.add(wall);
      }
    } catch (err) {
      if (!(err instanceof BudgetSpent)) throw err;
      // Its first time stays. What else it would have had is unknown, not deleted.
      walls = new Set([start.wall]);
      result.unrepeated++;
      result.doubtful.add(main.uid);
    }
  }
  const skipped = new Set<string>();
  for (const { moment, zone: its } of moments(component, "EXDATE", zones, floating)) {
    skipped.add(keyOf(moment, its));
  }
  for (const { moment, zone: its } of extra) {
    if (moment.kind !== start.kind) continue;
    walls.add(moment.kind === "date" ? moment.wall : toWall(toInstant(moment.wall, its), zone));
  }
  for (const wall of walls) {
    const at = startOf(main, wall);
    if (!isIn(main, at)) continue;
    const key = keyOf({ ...start, wall }, zone);
    // A day in EXDATE takes out what starts on it, also for timed events.
    if (changed.has(key) || skipped.has(key) || skipped.has(compact(wall).slice(0, 8))) continue;
    yield { entry: main, start: at, key };
  }
}

const startOf = (entry: Entry, wall: number): number =>
  entry.start.kind === "date" ? wall : toInstant(wall, entry.zone);

/** The rule's end as a wall time of the event. Null: written in a way nobody can read. */
function untilOf(rule: Rule, entry: Entry): number | undefined | null {
  if (rule.until === undefined) return undefined;
  const until = parseMoment(rule.until);
  if (!until) return null;
  // A day includes everything on it.
  if (until.kind === "date") return until.wall + DAY - 1;
  return until.utc && entry.start.kind === "time" ? toWall(until.wall, entry.zone) : until.wall;
}

/** The times in EXDATE or RDATE. Of a period, its start. */
function moments(
  component: Component,
  name: string,
  zones: Zones,
  floating: Zone,
): { moment: Moment; zone: Zone }[] {
  return all(component, name).flatMap((property) =>
    property.value.split(",").flatMap((value) => {
      const moment = parseMoment(value.split("/")[0] ?? "");
      return moment ? [{ moment, zone: zoneOf(property, moment, zones, floating) }] : [];
    }),
  );
}

/** `P1W`, `P1DT2H30M`. Days count as 24 hours. */
function parseDuration(value: string | undefined): number | null {
  const match =
    /^\+?P(?:(\d{1,4})W)?(?:(\d{1,5})D)?(?:T(?:(\d{1,6})H)?(?:(\d{1,7})M)?(?:(\d{1,9})S)?)?$/i.exec(
      value?.trim() ?? "",
    );
  if (!match) return null;
  const [weeks = 0, days = 0, hours = 0, minutes = 0, seconds = 0] = match
    .slice(1)
    .map((n) => Number(n ?? 0));
  return (weeks * 7 + days) * DAY + ((hours * 60 + minutes) * 60 + seconds) * 1000;
}

function toEvent({ entry, start, key }: Occurrence): IcsEvent {
  const { component, uid } = entry;
  const whole = entry.start.kind === "date";
  const time = (at: number, zone: Zone): IcsTime =>
    whole
      ? { date: new Date(at).toISOString().slice(0, 10) }
      : { dateTime: withOffset(at, zone), ...(zone.name && { timeZone: zone.name }) };
  const word = (name: string) => first(component, name)?.value.trim().toUpperCase();
  const event: IcsEvent = {
    id: key === undefined ? uid : `${uid}_${key}`,
    iCalUID: uid,
    ...(key !== undefined && { recurringEventId: uid }),
    status: word("STATUS") === "TENTATIVE" ? "tentative" : "confirmed",
    start: time(start, entry.zone),
    end: time(start + entry.duration, entry.endZone),
  };
  for (const name of ["summary", "description", "location"] as const) {
    const value = text(component, name.toUpperCase());
    if (value !== undefined) event[name] = value;
  }
  const organizer = first(component, "ORGANIZER");
  if (organizer) event.organizer = person(organizer);
  const attendees = all(component, "ATTENDEE");
  // As with Google: a long list is left out, and the event says so.
  if (attendees.length > MAX_ATTENDEES) event.attendeesOmitted = true;
  else if (attendees.length > 0) event.attendees = attendees.map(attendee);
  const visibility = word("CLASS");
  if (visibility === "PRIVATE") event.visibility = "private";
  if (visibility === "CONFIDENTIAL") event.visibility = "confidential";
  if (word("TRANSP") === "TRANSPARENT") event.transparency = "transparent";
  const link = webLink(first(component, "URL"));
  if (link !== undefined) event.htmlLink = link;
  const call = webLink(first(component, "X-GOOGLE-CONFERENCE"));
  if (call !== undefined) event.hangoutLink = call;
  const updated = parseMoment(first(component, "LAST-MODIFIED")?.value ?? "");
  if (updated) event.updated = new Date(updated.wall).toISOString();
  return event;
}

function withOffset(instant: number, zone: Zone): string {
  // Zones a file makes up can be off by seconds, which this notation has no room for.
  const minutes = Math.round(zone.offsetAt(instant) / 60_000);
  const local = new Date(instant + minutes * 60_000).toISOString().slice(0, 19);
  if (zone === UTC) return `${local}Z`;
  const two = (n: number): string => String(n).padStart(2, "0");
  const size = Math.abs(minutes);
  return `${local}${minutes < 0 ? "-" : "+"}${two(Math.floor(size / 60))}:${two(size % 60)}`;
}

function text(component: Component, name: string): string | undefined {
  const limit = name === "DESCRIPTION" ? MAX_TEXT : MAX_SHORT_TEXT;
  const value = unescapeText(cut(first(component, name)?.value ?? "", limit)).trim();
  return value === "" ? undefined : value;
}

/** Leaves no half character or escape at the end. */
const cut = (value: string, limit: number): string =>
  value.length <= limit ? value : value.slice(0, limit).replace(/[\uD800-\uDBFF\\]$/, "");

function person(property: Property): IcsPerson {
  const [, email] = /^mailto:(.{1,320})$/i.exec(property.value.trim()) ?? [];
  const name = cut(property.params.get("CN")?.trim() ?? "", MAX_SHORT_TEXT);
  return { ...(email && { email }), ...(name && { displayName: name }) };
}

const ANSWERS: Readonly<Record<string, string>> = {
  ACCEPTED: "accepted",
  DECLINED: "declined",
  TENTATIVE: "tentative",
  "NEEDS-ACTION": "needsAction",
};

function attendee(property: Property): IcsPerson & { responseStatus?: string; resource?: boolean } {
  const answer = ANSWERS[property.params.get("PARTSTAT")?.toUpperCase() ?? "NEEDS-ACTION"];
  const type = property.params.get("CUTYPE")?.toUpperCase();
  return {
    ...person(property),
    ...(answer && { responseStatus: answer }),
    ...((type === "ROOM" || type === "RESOURCE") && { resource: true }),
  };
}

function webLink(property: Property | undefined): string | undefined {
  const value = property?.value.trim();
  return value && value.length <= MAX_LINK && /^https?:\/\//i.test(value) && URL.canParse(value)
    ? value
    : undefined;
}
