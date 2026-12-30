import { createHash } from "node:crypto";
import {
  type Clock,
  type Connector,
  ConnectorFailure,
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
import { z } from "zod";
import { type IcsCalendar, type IcsWindow, readIcs } from "./calendar.ts";
import {
  type Change,
  compare,
  fromStored,
  type Known,
  type Snapshot,
  snapshotSchema,
  toStored,
} from "./snapshot.ts";
import { IcsError } from "./syntax.ts";

const DAY = 86_400_000;
/** The same window as for Google Calendar. */
const PAST = 30 * DAY;
const FUTURE = 180 * DAY;
const MAX_ITEMS = 500;
/** How long the calls of one round go on with the calendar the first one read. */
const REUSE = 5 * 60_000;

/** Where the calendar comes from. Failures are thrown as `ConnectorFailure`. */
export interface CalendarSource {
  read(signal: AbortSignal): Promise<Uint8Array>;
}

export interface IcsConnectorOptions {
  id: string;
  source: CalendarSource;
  /** A folder of this connector's own, for what it remembers between calls. */
  stateDir: string;
  /** IANA name, for times that name no zone. Default: this machine's. */
  timeZone?: string;
  clock?: Clock;
}

const cursorSchema = z.object({
  v: z.literal(1),
  /** The snapshot of what was handed over so far. */
  seen: z.string().regex(/^[0-9a-f]{32}$/),
});

interface Reading {
  readonly calendar: IcsCalendar;
  readonly window: IcsWindow;
  readonly at: number;
}

/**
 * A calendar as an iCalendar feed or file. The whole calendar is read each
 * time and compared with a snapshot of what was handed over before. Design:
 * DECISIONS.md "Calendar feed and file connector (M4-T02, part 2b-2a)".
 */
export class IcsConnector implements Connector {
  readonly id: string;
  readonly kind = "calendar";
  readonly provider = "ics";
  readonly capabilities = ["read"] as const;
  readonly #source: CalendarSource;
  readonly #snapshots: SnapshotStore<typeof snapshotSchema>;
  readonly #timeZone: string | undefined;
  readonly #clock: Clock;
  /** Kept while a round goes on, for the call that brings the cursor `after`. */
  #open: { after: string; reading: Reading } | null = null;

  constructor(opts: IcsConnectorOptions) {
    this.id = opts.id;
    this.#source = opts.source;
    this.#snapshots = new SnapshotStore(opts.stateDir, snapshotSchema);
    this.#timeZone = opts.timeZone;
    this.#clock = opts.clock ?? systemClock;
  }

  /** Failures are thrown: the host turns them into a status. */
  /** An item in words, for Ask (F13). */
  describe(item: RawItem): ItemDescription | null {
    return item.kind === "calendar.event"
      ? describeCalendarEvent(item, { provider: "Calendar feed" })
      : null;
  }

  /** What it asks of the owner, for triage (F4). */
  triage(item: RawItem): TriageNote | null {
    return item.kind === "calendar.event" ? triageCalendarEvent(item) : null;
  }

  async health(signal: AbortSignal): Promise<HealthReport> {
    const { calendar } = await this.#read(signal);
    const { unreadable, unrepeated, leftOut, unknownZones } = calendar;
    // Counts only: names in the file are other people's text.
    const notes = [
      unreadable > 0 && `events that could not be read: ${unreadable}`,
      unrepeated > 0 &&
        `events that repeat in a way DeskOS cannot follow (only the first time shows): ${unrepeated}`,
      leftOut > 0 && `events left out because there are too many: ${leftOut}`,
      unknownZones.length > 0 &&
        `unknown time zones (some times may be off): ${unknownZones.length}`,
    ].filter((note) => note !== false);
    return notes.length === 0
      ? { status: "ok" }
      : { status: "degraded", message: notes.join("; ") };
  }

  async fetchSince(raw: string | null, signal: AbortSignal): Promise<FetchPage> {
    const seen = decodeCursor(raw);
    const loaded = seen === null ? null : await this.#snapshots.load(seen);
    // Without its snapshot a cursor says nothing. Starting over repeats events, which ingestion allows.
    const before: Snapshot = loaded === null ? new Map() : fromStored(loaded);
    const open = this.#open;
    this.#open = null;
    const reading =
      open !== null && open.after === seen && this.#clock.now() - open.reading.at < REUSE
        ? open.reading
        : await this.#read(signal);
    const { base, changes } = compare(before, reading.calendar, reading.window);
    const page = changes.slice(0, MAX_ITEMS);
    const after = new Map<string, Known>(base);
    for (const change of page) {
      if (change.event) after.set(change.id, change.known);
      else after.delete(change.id);
    }
    signal.throwIfAborted();
    const next = await this.#snapshots.save(toStored(after), loaded === null ? null : seen);
    const more = changes.length > page.length;
    if (more) this.#open = { after: next, reading };
    const name = reading.calendar.name ?? this.id;
    return {
      items: page.map((change) => this.#toItem(change, name)),
      next: JSON.stringify({ v: 1, seen: next }),
      more,
    };
  }

  async #read(signal: AbortSignal): Promise<Reading> {
    const bytes = await this.#source.read(signal);
    const at = this.#clock.now();
    const timeZone = this.#timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const window = { from: at - PAST, to: at + FUTURE, timeZone };
    try {
      return { calendar: readIcs(bytes, window), window, at };
    } catch (err) {
      if (err instanceof IcsError) throw new ConnectorFailure("error", err.message);
      throw err;
    }
  }

  #toItem({ id, event }: Change, name: string): RawItem {
    const calendar = { id: this.id, name, primary: false };
    // Hashed: ids can be of any form, and some hold an email address, which the audit log need not.
    const hash = createHash("sha256").update(id).digest("base64url");
    const base = { source_id: `event:${hash}`, kind: "calendar.event" };
    if (event === null) return { ...base, data: { id, status: "cancelled", calendar } };
    const start = event.start.dateTime;
    return {
      ...base,
      // Whole-day events have a date and no moment.
      ...(start === undefined ? {} : { occurred_at: start }),
      data: { ...event, calendar },
      // What somebody wrote, deleted after the retention period (SPEC 9.8).
      raw: ["description"],
    };
  }
}

function decodeCursor(text: string | null): string | null {
  if (text === null) return null;
  try {
    return cursorSchema.safeParse(JSON.parse(text)).data?.seen ?? null;
  } catch {
    return null;
  }
}
