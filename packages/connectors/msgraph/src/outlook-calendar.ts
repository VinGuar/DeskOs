import { createHash } from "node:crypto";
import {
  type Clock,
  type Connector,
  describeCalendarEvent,
  type FetchPage,
  type HealthReport,
  type ItemDescription,
  type RawItem,
  SnapshotStore,
  systemClock,
  type TriageNote,
  triageCalendarEvent,
} from "@deskos/core";
import { type GraphClient, GraphFailure } from "./client.ts";
import { type EventRange, endpoints } from "./endpoints.ts";
import {
  type CalendarState,
  calendarStateSchema,
  newCalendarState,
} from "./outlook-calendar-state.ts";
import { cancelledItem, instantOf, toItem } from "./outlook-event.ts";
import { decodeCursor } from "./outlook-state.ts";
import type { DeltaPage, EventPage, GraphCalendar, GraphEvent } from "./schemas.ts";

const DAY = 86_400_000;
/** The window, counted from when it was set. The same as for Google and calendar files. */
const PAST_MS = 30 * DAY;
const FUTURE_MS = 180 * DAY;
/** A list of changes keeps its window, so a new one is started to move it along. */
const RENEW_MS = 7 * DAY;
/** Requests one call makes. */
const MAX_STEPS = 25;
/** A call starts on nothing further after this many items, or this long. The host allows 60 s. */
const ENOUGH_ITEMS = 100;
const ENOUGH_MS = 15_000;

export interface OutlookCalendarConnectorOptions {
  id: string;
  client: GraphClient;
  /** A folder of this connector's own, for what it remembers between calls. */
  stateDir: string;
  clock?: Clock;
}

/** One call's work: the state with quick access to what is known. */
interface Work {
  readonly state: CalendarState;
  readonly known: Map<string, { print: string; end: number | null }>;
  readonly calendar: GraphCalendar;
  readonly items: RawItem[];
}

/**
 * The owner's main Outlook calendar. Graph's list of changes only says whether
 * anything is new. If so, the whole window is listed and compared with what was
 * handed over before. Design: DECISIONS.md "Reading the Outlook calendar
 * (M4-T04, part 3)".
 */
export class OutlookCalendarConnector implements Connector {
  readonly id: string;
  readonly kind = "calendar";
  readonly provider = "microsoft";
  readonly capabilities = ["read"] as const;
  readonly #client: GraphClient;
  readonly #snapshots: SnapshotStore<typeof calendarStateSchema>;
  readonly #clock: Clock;
  #calendar: GraphCalendar | null = null;
  /** Events whose answer could not be read. For `health`. */
  readonly #unreadable = new Set<string>();
  #stoppedShort = false;

  constructor(opts: OutlookCalendarConnectorOptions) {
    this.id = opts.id;
    this.#client = opts.client;
    this.#snapshots = new SnapshotStore(opts.stateDir, calendarStateSchema);
    this.#clock = opts.clock ?? systemClock;
  }

  /** Failures are thrown: the host turns them into a status. */
  /** An item in words, for Ask (F13). */
  describe(item: RawItem): ItemDescription | null {
    return item.kind === "calendar.event"
      ? describeCalendarEvent(item, { provider: "Outlook calendar" })
      : null;
  }

  /** What it asks of the owner, for triage (F4). */
  triage(item: RawItem): TriageNote | null {
    return item.kind === "calendar.event" ? triageCalendarEvent(item) : null;
  }

  async health(signal: AbortSignal): Promise<HealthReport> {
    await this.#client.get(endpoints.calendar(), signal);
    const notes = [
      this.#unreadable.size > 0 && `events DeskOS could not read: ${this.#unreadable.size}`,
      this.#stoppedShort && "the calendar could not be listed to the end",
    ].filter((note) => note !== false);
    return notes.length > 0 ? { status: "degraded", message: notes.join("; ") } : { status: "ok" };
  }

  async fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    const started = this.#clock.now();
    // From the start: maybe with another account, whose calendar is another one.
    if (raw === null) this.#calendar = null;
    this.#calendar ??= await this.#client.get(endpoints.calendar(), signal);
    const seen = decodeCursor(raw);
    // Without its file a cursor says nothing. Starting over repeats events, which ingestion allows.
    const loaded = seen === null ? null : await this.#snapshots.load(seen);
    const state = loaded ?? newCalendarState();
    const known = new Map(state.known.map(([id, print, end]) => [id, { print, end }]));
    const work: Work = { state, known, calendar: this.#calendar, items: [] };
    if (state.stage === "idle") this.#beginRound(state);

    for (let steps = 0; state.stage !== "idle" && steps < MAX_STEPS; steps++) {
      const enough = work.items.length >= ENOUGH_ITEMS || this.#clock.now() - started >= ENOUGH_MS;
      if (steps > 0 && enough) break;
      try {
        if (state.stage === "changes") await this.#readChanges(state, signal);
        else if (state.stage === "list") await this.#readPage(work, signal);
        else await this.#lookUp(work, signal);
      } catch (err) {
        signal.throwIfAborted();
        // What is there is handed over. The next call meets the failure first.
        if (steps === 0) throw err;
        break;
      }
    }
    signal.throwIfAborted();
    state.known = [...known].map(([id, { print, end }]) => [id, print, end]);
    const next = await this.#snapshots.save(state, loaded === null ? null : seen);
    return {
      items: work.items,
      next: JSON.stringify({ v: 1, seen: next }),
      more: state.stage !== "idle",
    };
  }

  #beginRound(state: CalendarState): void {
    const age = this.#clock.now() - state.began;
    // One that began in the future was made with a wrong clock.
    if (state.changes === undefined || age < 0 || age >= RENEW_MS) this.#newWindow(state);
    state.stage = "changes";
    state.again = false;
  }

  #newWindow(state: CalendarState): void {
    state.began = this.#clock.now();
    delete state.changes;
    state.dirty = true;
  }

  /**
   * One page of the list of changes. It is read to its end before the window
   * is listed, so whatever changes during the listing is news next time.
   */
  async #readChanges(state: CalendarState, signal: AbortSignal): Promise<void> {
    const link = state.changes;
    let page: DeltaPage<unknown>;
    try {
      page = await this.#client.get(
        link === undefined
          ? endpoints.eventChanges(rangeOf(state))
          : endpoints.moreEventChanges(link),
        signal,
      );
    } catch (err) {
      if (link === undefined || !(err instanceof GraphFailure && err.linkEnded)) throw err;
      this.#newWindow(state);
      // Twice in a round: list the window without it. The next round asks for a new one.
      if (state.again) startListing(state);
      state.again = !state.again;
      return;
    }
    if (page.items.length > 0) state.dirty = true;
    state.changes = page.next ?? page.delta;
    if (page.delta === undefined) return;
    state.again = false;
    if (state.dirty) startListing(state);
    else state.stage = "idle";
  }

  /** One page of the window. */
  async #readPage(work: Work, signal: AbortSignal): Promise<void> {
    const { state, known } = work;
    const link = state.page;
    let page: EventPage;
    try {
      page = await this.#client.get(
        link === undefined ? endpoints.events(rangeOf(state)) : endpoints.moreEvents(link),
        signal,
      );
    } catch (err) {
      if (link === undefined || !isRefusal(err)) throw err;
      // The page link is no good. From the start once, then the next round tries again.
      if (state.again) {
        this.#stoppedShort = true;
        delete state.changes;
        state.stage = "idle";
      }
      startOver(state);
      state.again = !state.again;
      return;
    }
    for (const id of page.unreadable) this.#unreadable.add(id);
    state.found.push(...page.unreadable, ...page.events.map((e) => e.id));
    for (const event of page.events) this.#handOver(event, work);
    if (page.next !== undefined) {
      state.page = page.next;
      return;
    }
    const found = new Set(state.found);
    const { from } = rangeOf(state);
    state.missing = [];
    for (const [id, { end }] of known) {
      if (found.has(id)) continue;
      // The window moved on past it: nothing happened to the event.
      if (end !== null && end <= from) known.delete(id);
      else state.missing.push(id);
    }
    for (const id of this.#unreadable) if (!found.has(id)) this.#unreadable.delete(id);
    startOver(state);
    state.dirty = false;
    this.#stoppedShort = false;
    state.stage = state.missing.length > 0 ? "missing" : "idle";
  }

  /** An event that is no longer in the window: deleted, or moved out of it. */
  async #lookUp({ state, known, calendar, items }: Work, signal: AbortSignal): Promise<void> {
    const id = state.missing[0] as string;
    let event: GraphEvent | null = null;
    try {
      event = await this.#client.get(endpoints.event(id), signal);
    } catch (err) {
      if (!isRefusal(err)) throw err;
    }
    // Deleted events may still be found by their id, at their old time. Only one that
    // now lies elsewhere has moved.
    const moved = event !== null && !event.isCancelled && isOutside(event, rangeOf(state));
    items.push(moved && event ? toItem({ ...event, id }, calendar) : cancelledItem(id, calendar));
    known.delete(id);
    state.missing.shift();
    if (state.missing.length === 0) state.stage = "idle";
  }

  /** Only when it is new or says something else than before. */
  #handOver(event: GraphEvent, { known, calendar, items }: Work): void {
    this.#unreadable.delete(event.id);
    const item = toItem(event, calendar);
    const print = printOf(item);
    if (known.get(event.id)?.print === print) return;
    known.set(event.id, { print, end: instantOf(event.end) });
    items.push(item);
  }
}

const rangeOf = ({ began }: CalendarState): EventRange => ({
  from: Math.max(0, began - PAST_MS),
  to: began + FUTURE_MS,
});

function startOver(state: CalendarState): void {
  delete state.page;
  state.found = [];
}

function startListing(state: CalendarState): void {
  startOver(state);
  state.stage = "list";
}

function isOutside(event: GraphEvent, { from, to }: EventRange): boolean {
  const start = instantOf(event.start);
  const end = instantOf(event.end);
  return (start !== null && start >= to) || (end !== null && end <= from);
}

/** Without the time of the change, which alone is no news. */
function printOf(item: RawItem): string {
  const { updated: _, ...content } = item.data as { updated?: string };
  return createHash("sha256").update(JSON.stringify(content)).digest("base64url").slice(0, 16);
}

/**
 * Microsoft answered, but not with what this address should give. The sign-in,
 * limits, the network, and a 5xx concern the whole sync.
 */
function isRefusal(err: unknown): boolean {
  if (!(err instanceof GraphFailure) || err.status !== "error") return false;
  return err.httpStatus !== null && err.httpStatus >= 200 && err.httpStatus < 500;
}
