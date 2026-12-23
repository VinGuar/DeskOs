import { createHash } from "node:crypto";
import { z } from "zod";
import { type IcsCalendar, type IcsEvent, type IcsWindow, MADE_UP } from "./calendar.ts";

/** What is remembered of an event that was handed over. Its contents are not. */
export interface Known {
  /** Changes when the event does. */
  readonly print: string;
  /** Epoch ms. The UTC midnight for whole days. */
  readonly start: number;
  readonly end: number;
}
/** By event id. */
export type Snapshot = ReadonlyMap<string, Known>;

const DAY = 86_400_000;
/** Events that are missing for a reason other than deletion are remembered up to here. */
const MAX_KEPT = 5000;

/** A snapshot as it is stored. */
export const snapshotSchema = z.object({
  v: z.literal(1),
  events: z.array(z.tuple([z.string(), z.string(), z.number(), z.number()])),
});
type Stored = z.output<typeof snapshotSchema>;

export const fromStored = ({ events }: Stored): Snapshot =>
  new Map(events.map(([id, print, start, end]) => [id, { print, start, end }]));

export const toStored = (snapshot: Snapshot): Stored => ({
  v: 1,
  events: [...snapshot]
    .map(([id, { print, start, end }]): Stored["events"][number] => [id, print, start, end])
    .sort(([a], [b]) => (a < b ? -1 : 1)),
});

export type Change =
  | { readonly id: string; readonly event: IcsEvent; readonly known: Known }
  /** Deleted. */
  | { readonly id: string; readonly event: null };

export interface Comparison {
  /** What is known without the events that left the window. */
  readonly base: Snapshot;
  /** New and changed events in order of time, then deleted ones. */
  readonly changes: Change[];
}

/** What happened since `before`. */
export function compare(before: Snapshot, now: IcsCalendar, window: IcsWindow): Comparison {
  const present = new Map(now.events.map((event) => [event.id, event]));
  const changes: Change[] = [];
  for (const [id, event] of present) {
    const known = knownOf(event, now.name);
    if (before.get(id)?.print !== known.print) changes.push({ id, event, known });
  }
  const base = new Map<string, Known>();
  const last = now.events.at(-1);
  const cutAt = now.leftOut > 0 && last ? instantOf(last.start) : Number.POSITIVE_INFINITY;
  let kept = 0;
  for (const [id, known] of before) {
    if (!present.has(id)) {
      // A day of room at both ends, because whole days begin at a different moment
      // in every zone. The far end is settled once the window has moved on.
      if (known.end < window.from + DAY) continue;
      const beyond = known.start >= Math.min(cutAt, window.to - DAY);
      if (beyond || isDoubtful(id, now.doubtful)) {
        if (++kept > MAX_KEPT) continue;
      } else {
        changes.push({ id, event: null });
      }
    }
    base.set(id, known);
  }
  return { base, changes };
}

/** Whether an event may be missing only because DeskOS could not read it. */
function isDoubtful(id: string, doubtful: ReadonlySet<string>): boolean {
  if (doubtful.size === 0) return false;
  return (
    doubtful.has(id) ||
    doubtful.has(id.replace(/_\d{8}(T\d{6}Z)?$/, "")) ||
    (doubtful.has("") && id.startsWith(MADE_UP))
  );
}

function knownOf(event: IcsEvent, calendar: string | undefined): Known {
  // Some services write the time of the download as the time of the change.
  const { updated: _, ...content } = event;
  const text = JSON.stringify([calendar ?? null, content]);
  return {
    print: createHash("sha256").update(text).digest("base64url").slice(0, 16),
    start: instantOf(event.start),
    end: instantOf(event.end),
  };
}

const instantOf = (time: IcsEvent["start"]): number => Date.parse(time.dateTime ?? time.date ?? "");
