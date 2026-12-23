import { IcsError } from "./syntax.ts";

/**
 * Repeating events (RFC 5545 section 3.3.10), worked out in local wall-clock
 * time: a wall time here is the epoch ms of its fields read as UTC, so days are
 * always 24 hours long. Zones come in later.
 */

export const DAY = 86_400_000;

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
/** Times a day. More than that is not a calendar event. */
const MAX_TIMES = 24;

export interface Rule {
  readonly freq: "YEARLY" | "MONTHLY" | "WEEKLY" | "DAILY";
  readonly interval: number;
  readonly count?: number;
  /** As written: a date or a time, read by the caller, who knows the zone. */
  readonly until?: string;
  readonly months?: readonly number[];
  readonly monthDays?: readonly number[];
  /** `nth` 0 is every such day; -1 the last one of the month or year. */
  readonly weekdays?: readonly { readonly day: number; readonly nth: number }[];
  readonly hours?: readonly number[];
  readonly minutes?: readonly number[];
  readonly seconds?: readonly number[];
  readonly positions?: readonly number[];
  /** 0 is Sunday. */
  readonly weekStart: number;
}

/** A budget ran out. */
export class BudgetSpent extends IcsError {
  constructor() {
    super("the calendar repeats too many events to read");
  }
}

/**
 * How much work one file may cause. A file is untrusted, and a few lines can
 * ask for millions of occurrences. A part spends from the whole as well.
 */
export class Budget {
  #left: number;
  readonly #whole: Budget | null;
  constructor(steps: number, whole: Budget | null = null) {
    this.#left = steps;
    this.#whole = whole;
  }
  spend(steps: number): void {
    this.#whole?.spend(steps);
    this.#left -= steps;
    if (this.#left < 0) throw new BudgetSpent();
  }
  /** At most `steps` of what is left, for one thing. */
  part(steps: number): Budget {
    return new Budget(steps, this);
  }
}

/** Null: a rule DeskOS cannot follow (hourly and faster, week numbers, days of the year). */
export function parseRule(value: string): Rule | null {
  const parts = new Map<string, string>();
  for (const part of value.trim().toUpperCase().split(";")) {
    if (part === "") continue;
    const [key = "", text = ""] = part.split("=");
    if (parts.has(key)) return null;
    parts.set(key, text);
  }
  const take = (key: string): string | undefined => {
    const text = parts.get(key);
    parts.delete(key);
    return text;
  };
  const freq = take("FREQ");
  if (freq !== "YEARLY" && freq !== "MONTHLY" && freq !== "WEEKLY" && freq !== "DAILY") return null;
  const interval = numbers(take("INTERVAL"), 1, 10_000);
  const count = numbers(take("COUNT"), 1, 1_000_000);
  const until = take("UNTIL");
  const months = numbers(take("BYMONTH"), 1, 12);
  const monthDays = numbers(take("BYMONTHDAY"), -31, 31);
  const hours = numbers(take("BYHOUR"), 0, 23);
  const minutes = numbers(take("BYMINUTE"), 0, 59);
  const seconds = numbers(take("BYSECOND"), 0, 59);
  const positions = numbers(take("BYSETPOS"), -366, 366);
  const weekdays = readWeekdays(take("BYDAY"));
  const weekStart = WEEKDAYS.indexOf(take("WKST") ?? "MO");
  if (weekStart === -1 || parts.size > 0) return null;
  if (interval === null || count === null || months === null || monthDays === null) return null;
  if (hours === null || minutes === null || seconds === null || positions === null) return null;
  if ((hours?.length ?? 1) * (minutes?.length ?? 1) * (seconds?.length ?? 1) > MAX_TIMES)
    return null;
  if (weekdays === null || monthDays?.includes(0) || positions?.includes(0)) return null;
  return {
    freq,
    interval: interval?.[0] ?? 1,
    weekStart,
    ...(count?.[0] === undefined ? {} : { count: count[0] }),
    ...(until === undefined ? {} : { until }),
    ...(months && { months }),
    ...(monthDays && { monthDays }),
    ...(weekdays && { weekdays }),
    ...(hours && { hours }),
    ...(minutes && { minutes }),
    ...(seconds && { seconds }),
    ...(positions && { positions }),
  };
}

/** Undefined: not in the rule. Null: not usable. */
function numbers(text: string | undefined, min: number, max: number): number[] | null | undefined {
  if (text === undefined) return undefined;
  const found = new Set<number>();
  for (const part of text.split(",")) {
    if (!/^[+-]?\d{1,7}$/.test(part)) return null;
    const n = Number(part);
    if (n < min || n > max) return null;
    found.add(n);
  }
  return [...found];
}

function readWeekdays(text: string | undefined): Rule["weekdays"] | null {
  if (text === undefined) return undefined;
  const found = new Map<string, { day: number; nth: number }>();
  for (const part of text.split(",")) {
    const [, nth, name = ""] = /^([+-]?\d{1,2})?([A-Z]{2})$/.exec(part) ?? [];
    const day = WEEKDAYS.indexOf(name);
    if (day === -1) return null;
    const entry = { day, nth: Number(nth ?? 0) };
    found.set(`${entry.nth} ${day}`, entry);
  }
  return [...found.values()];
}

export interface Span {
  /** Wall times, both inclusive. */
  readonly from: number;
  readonly to: number;
}

/**
 * The wall times in `span` at which something that starts at `start` happens,
 * in order. `until` is the rule's, as a wall time. The start itself always
 * counts as the first one, also when the rule does not name it.
 */
export function expand(
  rule: Rule,
  start: number,
  until: number | undefined,
  span: Span,
  budget: Budget,
): number[] {
  const last = Math.min(span.to, until ?? Number.POSITIVE_INFINITY);
  const found: number[] = [];
  let left = rule.count ?? Number.POSITIVE_INFINITY;
  const add = (wall: number): void => {
    left--;
    if (wall >= span.from && wall <= span.to) found.push(wall);
  };
  add(start);
  const times = timesOf(rule, start);
  // Counting has to begin at the start. Anything else can skip ahead.
  const skipTo = rule.count === undefined ? Math.max(start, span.from) : start;
  for (let i = firstPeriod(rule, start, skipTo); left > 0; i++) {
    const period = periodOf(rule, start, i);
    if (period.begins > last) break;
    const days = daysOf(rule, start, period).sort((a, b) => a - b);
    budget.spend(1 + days.length * times.length);
    let walls = days.flatMap((day) => times.map((time) => day + time));
    if (rule.positions) {
      const picked = rule.positions.map((p) => walls.at(p > 0 ? p - 1 : p));
      walls = [...new Set(picked)].filter((w) => w !== undefined).sort((a, b) => a - b);
    }
    for (const wall of walls) {
      if (wall > last || left <= 0) return found;
      if (wall > start) add(wall);
    }
  }
  return found;
}

/** Times of day, in ms, in order. */
function timesOf(rule: Rule, start: number): number[] {
  const at = new Date(start);
  const hours = rule.hours ?? [at.getUTCHours()];
  const minutes = rule.minutes ?? [at.getUTCMinutes()];
  const seconds = rule.seconds ?? [at.getUTCSeconds()];
  return hours
    .flatMap((h) => minutes.flatMap((m) => seconds.map((s) => ((h * 60 + m) * 60 + s) * 1000)))
    .sort((a, b) => a - b);
}

/** One year, month, week, or day of the rule. `month` counts from year 0. */
interface Period {
  readonly begins: number;
  readonly month: number;
}

const dayOf = (wall: number): number => Math.floor(wall / DAY) * DAY;
const monthOf = (wall: number): number => {
  const date = new Date(wall);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
};
/** Day 0 is the last one of the month before. */
const dateOf = (month: number, day: number): number =>
  Date.UTC(Math.floor(month / 12), month % 12, day);
const weekdayOf = (day: number): number => new Date(day).getUTCDay();
const weekOf = (rule: Rule, wall: number): number => {
  const day = dayOf(wall);
  return day - ((weekdayOf(day) - rule.weekStart + 7) % 7) * DAY;
};

function periodOf(rule: Rule, start: number, index: number): Period {
  const steps = index * rule.interval;
  if (rule.freq === "YEARLY" || rule.freq === "MONTHLY") {
    const month =
      rule.freq === "MONTHLY"
        ? monthOf(start) + steps
        : (new Date(start).getUTCFullYear() + steps) * 12;
    return { begins: dateOf(month, 1), month };
  }
  const begins =
    rule.freq === "WEEKLY" ? weekOf(rule, start) + steps * 7 * DAY : dayOf(start) + steps * DAY;
  return { begins, month: monthOf(begins) };
}

/** The period that `wall` falls in, or the one before it. */
function firstPeriod(rule: Rule, start: number, wall: number): number {
  const between =
    rule.freq === "YEARLY"
      ? new Date(wall).getUTCFullYear() - new Date(start).getUTCFullYear()
      : rule.freq === "MONTHLY"
        ? monthOf(wall) - monthOf(start)
        : rule.freq === "WEEKLY"
          ? (weekOf(rule, wall) - weekOf(rule, start)) / (7 * DAY)
          : (dayOf(wall) - dayOf(start)) / DAY;
  return Math.max(0, Math.floor(between / rule.interval));
}

function daysOf(rule: Rule, start: number, period: Period): number[] {
  switch (rule.freq) {
    case "DAILY": {
      const day = period.begins;
      const fits =
        inMonths(rule, day) && onWeekdays(rule, day) && (!rule.monthDays || onMonthDays(rule, day));
      return fits ? [day] : [];
    }
    case "WEEKLY": {
      const wanted = rule.weekdays?.map((w) => w.day) ?? [weekdayOf(dayOf(start))];
      return [...new Set(wanted)]
        .map((day) => period.begins + ((day - rule.weekStart + 7) % 7) * DAY)
        .filter((day) => inMonths(rule, day));
    }
    case "MONTHLY":
      return inMonths(rule, period.begins) ? daysOfMonth(rule, start, period.month) : [];
    case "YEARLY": {
      if (rule.weekdays && !rule.monthDays && !rule.months) {
        return pickWeekdays(rule, period.begins, dateOf(period.month + 12, 1));
      }
      // Days of the month without a month mean every month.
      const every = rule.monthDays ? MONTHS : [new Date(start).getUTCMonth() + 1];
      return (rule.months ?? every).flatMap((m) => daysOfMonth(rule, start, period.month + m - 1));
    }
  }
}

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

function daysOfMonth(rule: Rule, start: number, month: number): number[] {
  const begins = dateOf(month, 1);
  const ends = dateOf(month + 1, 1);
  if (rule.monthDays) {
    const days = rule.monthDays.map((d) => (d > 0 ? begins + (d - 1) * DAY : ends + d * DAY));
    // The 31st of a short month does not exist. Nor does its -31st.
    return [...new Set(days)].filter((d) => d >= begins && d < ends && onWeekdays(rule, d));
  }
  if (rule.weekdays) return pickWeekdays(rule, begins, ends);
  const day = begins + (new Date(start).getUTCDate() - 1) * DAY;
  return day < ends ? [day] : [];
}

/** Every Monday, the second Monday, or the last Monday between two days (`ends` not included). */
function pickWeekdays(rule: Rule, begins: number, ends: number): number[] {
  const found = new Set<number>();
  for (const { day, nth } of rule.weekdays ?? []) {
    const days: number[] = [];
    const firstOne = begins + ((day - weekdayOf(begins) + 7) % 7) * DAY;
    for (let d = firstOne; d < ends; d += 7 * DAY) days.push(d);
    const picked = nth === 0 ? days : [days.at(nth > 0 ? nth - 1 : nth)];
    for (const d of picked) if (d !== undefined) found.add(d);
  }
  return [...found];
}

const inMonths = (rule: Rule, day: number): boolean =>
  rule.months?.includes(new Date(day).getUTCMonth() + 1) ?? true;

const onWeekdays = (rule: Rule, day: number): boolean =>
  rule.weekdays?.some((w) => w.day === weekdayOf(day)) ?? true;

function onMonthDays(rule: Rule, day: number): boolean {
  const date = new Date(day).getUTCDate();
  const length = new Date(dateOf(monthOf(day) + 1, 0)).getUTCDate();
  return rule.monthDays?.some((d) => (d > 0 ? d : length + d + 1) === date) ?? true;
}
