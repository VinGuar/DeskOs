import { createHash } from "node:crypto";
import {
  type Clock,
  type Connector,
  describeCalendarEvent,
  type FetchPage,
  type HealthReport,
  type ItemDescription,
  type Listing,
  type RawItem,
  systemClock,
  type TriageNote,
  triageCalendarEvent,
} from "@deskos/core";
import { z } from "zod";
import {
  type CalendarCursor,
  decodeCursor,
  fingerprint,
  isPageToken,
  isSyncToken,
  MAX_CALENDARS,
} from "./calendar-cursor.ts";
import { type GoogleClient, GoogleFailure } from "./client.ts";
import { type EventRange, endpoints } from "./endpoints.ts";
import type { EventPage, GoogleCalendar, GoogleEvent } from "./schemas.ts";

/** Which calendars there are, and their events. Not sharing rules or settings. */
export const CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events.readonly",
] as const;

const DAY = 86_400;
/** A full listing covers this much, counted from when it began. */
const PAST = 30 * DAY;
const FUTURE = 180 * DAY;
/** The window stands still between full listings, so they are repeated to move it along. */
const RELIST = 7 * DAY;
/** A call takes on no further calendar once it has done this much. The host allows 60 s. */
const ENOUGH_ITEMS = 100;
/** Failures of one calendar in a row before the others go first. */
const MAX_TRIES = 3;
const ENOUGH_MS = 15_000;
const MAX_LIST_PAGES = 4;
/** The host takes 512 characters for a whole `source_id`; Google's event ids go to 1024. */
const MAX_EVENT_ID = 400;

export interface GoogleCalendarConnectorOptions {
  id: string;
  client: GoogleClient;
  clock?: Clock;
}

interface Stop {
  readonly key: string;
  readonly calendar: GoogleCalendar;
}
type At = NonNullable<CalendarCursor["at"]>;

/**
 * Google Calendar, read in rounds: every calendar the owner has ticked in
 * Google Calendar once, spread over as many calls as it takes (`more` is true
 * until the round ends). Design: DECISIONS.md "Reading Google Calendar
 * (M4-T02, part 2a)".
 */
export class GoogleCalendarConnector implements Connector {
  readonly id: string;
  readonly kind = "calendar";
  readonly provider = "google";
  readonly capabilities = ["read"] as const;
  readonly #client: GoogleClient;
  readonly #clock: Clock;
  /** Calendars Google refused when last asked, by key, with the reason. For `health`. */
  readonly #unreadable = new Map<string, string>();
  /** Failures of Google's own, in a row, by calendar. */
  readonly #failures = new Map<string, number>();
  #read = 0;
  #leftOut = 0;

  constructor(opts: GoogleCalendarConnectorOptions) {
    this.id = opts.id;
    this.#client = opts.client;
    this.#clock = opts.clock ?? systemClock;
  }

  /** Failures are thrown: the host turns them into a status. */
  /** An item in words, for Ask (F13). */
  describe(item: RawItem): ItemDescription | null {
    return item.kind === "calendar.event"
      ? describeCalendarEvent(item, { provider: "Google Calendar" })
      : null;
  }

  /** What it asks of the owner, for triage (F4). */
  triage(item: RawItem): TriageNote | null {
    return item.kind === "calendar.event" ? triageCalendarEvent(item) : null;
  }

  async health(signal: AbortSignal): Promise<HealthReport> {
    await this.#client.get(endpoints.primaryCalendar(), signal);
    const [reason] = this.#unreadable.values();
    if (reason !== undefined) {
      return {
        status: this.#unreadable.size >= this.#read ? "error" : "degraded",
        message:
          `could not read ${this.#unreadable.size} of ${this.#read} calendars: ${reason}`.slice(
            0,
            500,
          ),
      };
    }
    if (this.#leftOut > 0) {
      return {
        status: "degraded",
        message: `reads at most ${MAX_CALENDARS} calendars, ${this.#leftOut} left out: untick some in Google Calendar`,
      };
    }
    return { status: "ok" };
  }

  async fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    const stops = await this.#stops(signal);
    const old = decodeCursor(raw);
    const cursor: CalendarCursor = { v: 1, seen: {} };
    // Forgets calendars that are no longer ticked.
    for (const { key } of stops) {
      const seen = old?.seen[key];
      if (seen) cursor.seen[key] = seen;
    }
    const first = Math.max(
      0,
      stops.findIndex((s) => s.key === old?.at?.cal),
    );
    let walk = stops[first]?.key === old?.at?.cal ? old?.at : undefined;
    const items: RawItem[] = [];
    const listings: Listing[] = [];
    // A calendar no longer read (unticked, removed, left out) leaves nothing behind.
    const keys = new Set(stops.map((s) => s.key));
    const read = new Set([...Object.keys(old?.seen ?? {}), ...(old?.at ? [old.at.cal] : [])]);
    const now = Math.floor(this.#clock.now() / 1000);
    for (const key of [...read].sort()) {
      if (!keys.has(key)) {
        listings.push({ prefix: prefixOf(key), mark: `gone:${now}`, first: true, last: true });
      }
    }
    const started = this.#clock.now();
    let at = first;
    while (at < stops.length) {
      const stop = stops[at] as Stop;
      try {
        const result = await this.#readPage(stop, cursor, walk, signal);
        items.push(...result.items);
        if (result.listing) listings.push(result.listing);
        walk = result.walk;
        this.#unreadable.delete(stop.key);
        this.#failures.delete(stop.key);
      } catch (err) {
        signal.throwIfAborted();
        if (!isRefusal(err) && !this.#failedTooOften(stop.key, err)) {
          // Hand over what earlier calendars gave. The next call meets the failure first.
          if (at > first) break;
          throw err;
        }
        // Its sync token stays, so nothing is lost if it becomes readable again.
        this.#unreadable.set(stop.key, err.message);
        walk = undefined;
      }
      if (walk !== undefined) break;
      at++;
      if (items.length >= ENOUGH_ITEMS || this.#clock.now() - started >= ENOUGH_MS) break;
    }
    const next = stops[at];
    if (next) cursor.at = walk ?? { cal: next.key };
    return {
      items,
      ...(listings.length > 0 ? { listings } : {}),
      next: JSON.stringify(cursor),
      more: next !== undefined,
    };
  }

  /**
   * Counts a failure of Google's own (5xx) for one calendar. True from the
   * third in a row on: then it holds up the others no more, until it reads again.
   */
  #failedTooOften(key: string, err: unknown): err is GoogleFailure {
    const isGoogles =
      err instanceof GoogleFailure &&
      err.status === "error" &&
      err.httpStatus !== null &&
      err.httpStatus >= 500;
    if (!isGoogles) return false;
    const failures = (this.#failures.get(key) ?? 0) + 1;
    this.#failures.set(key, failures);
    return failures >= MAX_TRIES;
  }

  /** The calendars to read, always in the same order: the main one, then by id. */
  async #stops(signal: AbortSignal): Promise<Stop[]> {
    const all: GoogleCalendar[] = [];
    let page: string | undefined;
    for (let i = 0; i < MAX_LIST_PAGES; i++) {
      const got = await this.#client.get(endpoints.calendars(page), signal);
      all.push(...got.items);
      page = got.nextPageToken;
      if (page === undefined) break;
    }
    const wanted = all
      .filter((c) => c.primary || (c.selected && !c.hidden))
      // Free/busy access shows blocks without saying what they are.
      .filter((c) => !c.deleted && c.accessRole !== "freeBusyReader")
      .sort((a, b) => Number(b.primary ?? false) - Number(a.primary ?? false) || order(a.id, b.id));
    const stops = wanted
      .slice(0, MAX_CALENDARS)
      .map((calendar) => ({ key: fingerprint(calendar.id), calendar }));
    this.#read = stops.length;
    this.#leftOut = wanted.length - stops.length;
    const keys = new Set(stops.map((s) => s.key));
    for (const key of this.#unreadable.keys()) if (!keys.has(key)) this.#unreadable.delete(key);
    for (const key of this.#failures.keys()) if (!keys.has(key)) this.#failures.delete(key);
    return stops;
  }

  /**
   * One page of one calendar. `walk` in the result: there is more of it.
   * `listing`: the page is part of a full listing.
   */
  async #readPage(
    { key, calendar }: Stop,
    cursor: CalendarCursor,
    walk: At | undefined,
    signal: AbortSignal,
  ): Promise<{ items: RawItem[]; walk: At | undefined; listing?: Listing }> {
    const now = Math.floor(this.#clock.now() / 1000);
    const ask = (range: EventRange, page?: string) =>
      this.#client.get(endpoints.events(calendar.id, range, page), signal);
    const seen = cursor.seen[key];
    const resumed = walk?.full !== undefined || seen !== undefined ? walk?.page : undefined;
    /** When this full listing began. Null: only what changed since the sync token. */
    let full = resumed === undefined ? null : (walk?.full ?? null);
    if (seen === undefined || (resumed === undefined && isDue(seen.s, now))) full ??= now;
    let got: EventPage;
    let first = false;
    if (full !== null || seen === undefined) {
      got = await ask(windowOf(full ?? now), resumed);
      first = resumed === undefined;
    } else {
      try {
        got = await ask({ syncToken: seen.t }, resumed);
      } catch (err) {
        if (!isStale(err)) throw err;
        delete cursor.seen[key];
        full = now;
        got = await ask(windowOf(now));
        first = true;
      }
    }
    const items = got.items.map((event) => toItem(key, calendar, event));
    const last = got.nextPageToken === undefined;
    const listing = full === null ? {} : { listing: listingOf(key, full, first, last) };
    if (got.nextPageToken !== undefined) {
      if (!isPageToken(got.nextPageToken)) throw unusable("page");
      const at = { cal: key, page: got.nextPageToken, ...(full === null ? {} : { full }) };
      return { items, walk: at, ...listing };
    }
    if (got.nextSyncToken === undefined || !isSyncToken(got.nextSyncToken)) throw unusable("sync");
    cursor.seen[key] = { t: got.nextSyncToken, s: full ?? seen?.s ?? now };
    return { items, walk: undefined, ...listing };
  }
}

const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Time for a full listing. One that began in the future was made with a wrong clock. */
const isDue = (began: number, now: number): boolean => began > now || now - began >= RELIST;

const windowOf = (began: number): { from: number; to: number } => ({
  from: (began - PAST) * 1000,
  to: (began + FUTURE) * 1000,
});

const prefixOf = (key: string): string => `event:${key}:`;

/**
 * A full listing names every event of the calendar in its window. Google goes by
 * overlap and `occurred_at` is the start, so a day is left out at either end:
 * an event that ends right where the window begins is not listed.
 */
function listingOf(key: string, began: number, first: boolean, last: boolean): Listing {
  const { from, to } = windowOf(began);
  return {
    prefix: prefixOf(key),
    mark: String(began),
    first,
    last,
    from: new Date(from + DAY * 1000).toISOString(),
    to: new Date(to - DAY * 1000).toISOString(),
  };
}

/** Google no longer takes a sync token (410), or a page token that goes with it. */
const isStale = (err: unknown): boolean =>
  err instanceof GoogleFailure && (err.httpStatus === 410 || err.httpStatus === 400);

/**
 * Google answered, but this one calendar cannot be read. Anything else (the
 * sign-in, rate limit, network, a 5xx) concerns the whole sync and is thrown.
 */
function isRefusal(err: unknown): err is GoogleFailure {
  if (!(err instanceof GoogleFailure) || err.status !== "error") return false;
  const status = err.httpStatus;
  return status !== null && status >= 200 && status < 500;
}

const unusable = (what: "page" | "sync"): GoogleFailure =>
  new GoogleFailure("error", `Google sent no usable ${what} token`, { httpStatus: 200 });

/** The calendar is part of the id: a shared meeting has the same event id in every calendar. */
function toItem(key: string, calendar: GoogleCalendar, event: GoogleEvent): RawItem {
  const id =
    event.id.length <= MAX_EVENT_ID
      ? event.id
      : createHash("sha256").update(event.id).digest("base64url");
  const from = {
    id: calendar.id,
    name: calendar.summaryOverride ?? calendar.summary ?? calendar.id,
    primary: calendar.primary ?? false,
  };
  const base = { source_id: `${prefixOf(key)}${id}`, kind: "calendar.event" };
  if (event.status === "cancelled") {
    // Google can still send what a deleted event said. Nothing needs it.
    return { ...base, data: { id: event.id, status: event.status, calendar: from } };
  }
  const start = event.start?.dateTime;
  return {
    ...base,
    // Whole-day events have a date and no moment.
    ...(isInstant(start) ? { occurred_at: start } : {}),
    data: { ...event, calendar: from },
    // What somebody wrote, deleted after the retention period (SPEC 9.8).
    raw: ["description"],
  };
}

/** What core accepts as a time. */
const instant = z.iso.datetime({ offset: true });
const isInstant = (value: string | undefined): value is string => instant.safeParse(value).success;
