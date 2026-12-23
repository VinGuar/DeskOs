import { isValidTimeZone } from "@deskos/core";
import { type Budget, DAY, expand, parseRule } from "./recurrence.ts";
import { all, type Component, first, type Property } from "./syntax.ts";

/** Wall times are epoch ms of the local fields read as UTC, as in recurrence.ts. */
export interface Zone {
  /** The IANA name. Undefined for a zone only the file describes. */
  readonly name?: string;
  /** Local time minus UTC, in ms. */
  offsetAt(instant: number): number;
}

export const UTC: Zone = { name: "UTC", offsetAt: () => 0 };

/**
 * When a wall time happens. One that happens twice is the first; one that is
 * skipped counts from the offset before the gap (RFC 5545 section 3.3.5).
 */
export function toInstant(wall: number, zone: Zone): number {
  const before = zone.offsetAt(wall - DAY);
  const after = zone.offsetAt(wall + DAY);
  const fits = [wall - before, wall - after]
    .filter((instant) => instant + zone.offsetAt(instant) === wall)
    .sort((a, b) => a - b);
  return fits[0] ?? wall - before;
}

export const toWall = (instant: number, zone: Zone): number => instant + zone.offsetAt(instant);

export type Moment =
  | { readonly kind: "date"; readonly wall: number }
  /** `utc`: written with a Z. */
  | { readonly kind: "time"; readonly wall: number; readonly utc: boolean };

/** `20261223` or `20261223T090000`, with a Z for UTC. */
export function parseMoment(text: string): Moment | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/i.exec(text.trim());
  if (!match) return null;
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = match
    .slice(1, 7)
    .map((n) => Number(n ?? 0));
  if (year < 1000 || hour > 23 || minute > 59 || second > 60) return null;
  const date = Date.UTC(year, month - 1, day);
  // 30 February would silently become 1 or 2 March.
  const read = new Date(date);
  if (read.getUTCMonth() !== month - 1 || read.getUTCDate() !== day) return null;
  if (match[4] === undefined) return { kind: "date", wall: date };
  const wall = date + ((hour * 60 + minute) * 60 + Math.min(second, 59)) * 1000;
  return { kind: "time", wall, utc: match[7] !== undefined };
}

/** Looking up a zone costs time and memory, and a file can make up names. */
const MAX_ZONES = 200;

/** The zones of one file. */
export class Zones {
  readonly #described: ReadonlyMap<string, Component>;
  readonly #known = new Map<string, Zone | null>();
  readonly #budget: Budget;
  /** Names the file uses without saying what they mean. */
  readonly unknown = new Set<string>();

  constructor(calendar: Component, budget: Budget) {
    this.#budget = budget;
    this.#described = new Map(
      calendar.children
        .filter((c) => c.name === "VTIMEZONE")
        .map((c) => [first(c, "TZID")?.value.trim() ?? "", c]),
    );
  }

  /** `fallback` is for a property that names no zone, or one nobody knows. */
  of(property: Property, fallback: Zone): Zone {
    const id = property.params.get("TZID")?.trim();
    if (!id) return fallback;
    const zone = this.find(id);
    if (!zone) this.unknown.add(id);
    return zone ?? fallback;
  }

  find(id: string): Zone | null {
    let zone = this.#known.get(id);
    if (zone === undefined) {
      if (this.#known.size >= MAX_ZONES) return null;
      zone = this.#make(id);
      this.#known.set(id, zone);
    }
    return zone;
  }

  #make(id: string): Zone | null {
    // `/some.org/2021/America/New_York` is a way to write a name too.
    const name = /(?:^|\/)([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){1,2})$/.exec(id)?.[1];
    for (const candidate of name === undefined ? [] : [name, name.replace(/^[^/]+\//, "")]) {
      if (candidate.includes("/") && isValidTimeZone(candidate)) return ianaZone(candidate);
    }
    // Names such as "Eastern Standard Time" mean what the file says they mean.
    const described = this.#described.get(id);
    const zone = described && describedZone(described, this.#budget);
    if (zone) return zone;
    return isValidTimeZone(id) ? ianaZone(id) : null;
  }
}

/** Offsets only ever change on a quarter of an hour (in UTC). */
const QUARTER = 900_000;

export function ianaZone(name: string): Zone {
  // Formatting is slow, and a daily event asks for the same days as every other one.
  const known = new Map<number, number>();
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: name,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  return {
    name,
    offsetAt(instant) {
      const whole = Math.floor(instant / QUARTER) * QUARTER;
      const cached = known.get(whole);
      if (cached !== undefined) return cached;
      const fields: Record<string, number> = {};
      for (const { type, value } of format.formatToParts(whole)) fields[type] = Number(value);
      const { year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0 } = fields;
      const offset = Date.UTC(year, month - 1, day, hour, minute, second) - whole;
      known.set(whole, offset);
      return offset;
    },
  };
}

/** One STANDARD or DAYLIGHT part of a VTIMEZONE: from these times on, this offset. */
interface Observance {
  readonly before: number;
  readonly after: number;
  /** Onsets as instants, around a year. */
  onsets(year: number): number[];
}

const yearStart = (year: number): number => Date.UTC(year, 0, 1);

function describedZone(component: Component, budget: Budget): Zone | null {
  const observances = component.children
    .filter((c) => c.name === "STANDARD" || c.name === "DAYLIGHT")
    .map((c) => observanceOf(c, budget))
    .filter((o) => o !== null);
  const earliest = observances[0];
  if (!earliest) return null;
  const years = new Map<number, { at: number; before: number; after: number }[]>();
  const around = (year: number) => {
    let changes = years.get(year);
    if (!changes) {
      changes = observances
        .flatMap((o) => o.onsets(year).map((at) => ({ at, before: o.before, after: o.after })))
        .sort((a, b) => a.at - b.at);
      budget.spend(changes.length);
      years.set(year, changes);
    }
    return changes;
  };
  return {
    offsetAt(instant) {
      const changes = around(new Date(instant).getUTCFullYear());
      const current = changes.findLast((c) => c.at <= instant);
      return current?.after ?? changes[0]?.before ?? earliest.after;
    },
  };
}

function observanceOf(component: Component, budget: Budget): Observance | null {
  const start = parseMoment(first(component, "DTSTART")?.value ?? "");
  const before = parseOffset(first(component, "TZOFFSETFROM")?.value);
  const after = parseOffset(first(component, "TZOFFSETTO")?.value);
  if (!start || before === null || after === null) return null;
  const extra = all(component, "RDATE")
    .flatMap((p) => p.value.split(","))
    .map((text) => parseMoment(text)?.wall)
    .filter((wall) => wall !== undefined);
  const text = first(component, "RRULE")?.value;
  const rule = text === undefined ? null : parseRule(text);
  const end = rule?.until === undefined ? null : parseMoment(rule.until);
  // The end of a zone's rule is in UTC, its onsets are local.
  const until = end ? end.wall + (end.kind === "time" && end.utc ? before : 0) : undefined;
  return {
    before,
    after,
    onsets(year) {
      // The year before too: its last change still holds in January. A rule that
      // has ended holds from its last onset on.
      const to = yearStart(year + 1) + DAY;
      const from = Math.min(yearStart(year - 1), until ?? Number.POSITIVE_INFINITY) - 366 * DAY;
      const repeated = rule
        ? expand(
            rule,
            start.wall,
            until,
            { from: rule.count === undefined ? from : start.wall, to },
            budget,
          )
        : [];
      return [start.wall, ...extra, ...repeated].map((wall) => wall - before);
    },
  };
}

/** `-0500`, `+053000` */
function parseOffset(text: string | undefined): number | null {
  const match = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(text?.trim() ?? "");
  if (!match) return null;
  const [, sign, hours, minutes, seconds] = match;
  const size = ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds ?? 0)) * 1000;
  return size > DAY ? null : sign === "-" ? -size : size;
}
