import { wallClock, wallToInstant } from "../scheduler/triggers.ts";
import { cutText, oneLine } from "../util/text.ts";
import { ownSentences } from "./question.ts";

/**
 * Deadlines written in a text (F4): "by Friday", "due January 8", "before 5pm
 * tomorrow". In two steps, because a connector knows the text and core knows
 * the owner's time zone: `findDue` quotes the words, `dueDate` says which day
 * they mean. English only, besides dates like 2027-01-08. What can be read in
 * two ways (1/5, 5:30, a time in a zone that is named) is left out or kept as a
 * day: no deadline is better than a wrong one. Design: DECISIONS.md "Deadlines
 * in a text (M5-T03, part 1c)".
 */

/** Longest quote. What the pattern takes is shorter. */
export const DUE_MAX = 100;

const DAY_MS = 86_400_000;
/** A date without a year may lie this far back: a reminder of something overdue. */
const OVERDUE_DAYS = 60;

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

const WEEKDAY =
  "(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)";
const MONTH =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const NTH = "\\d{1,2}(?:st|nd|rd|th)";
const YEAR = "(?:,? 20\\d\\d(?!\\d))?";
const CLOSE =
  "(?:the )?(?:end of (?:the )?(?:business )?day|close of business|eod|eob|cob|midnight)";
const TIME =
  "(?:at )?(?:\\d{1,2}(?:[:.][0-5]\\d)? ?[ap]\\.?m\\b\\.?|(?:[01]\\d|2[0-3]):[0-5]\\d|noon)";
const DATE = [
  "20\\d\\d-\\d\\d-\\d\\d(?!\\d)",
  // Before a weekday alone: in "Friday, January 8" the date counts.
  `(?:${WEEKDAY},? )?${MONTH}\\.? \\d{1,2}(?:st|nd|rd|th)?(?![\\d:])${YEAR}`,
  `(?:${WEEKDAY},? )?(?:the )?\\d{1,2}(?:st|nd|rd|th)? (?:of )?${MONTH}\\b${YEAR}`,
  // Not "by the 3rd party".
  `(?:${WEEKDAY},? )?the ${NTH}(?= ?(?:$|[^\\w ]|(?:at|so|if|to|please|and|or)\\b))`,
  "today|tonight|tomorrow",
  "(?:the )?end of (?:the |this )?(?:week|month)|eow|eom",
  `(?:this |next )?${WEEKDAY}(?! (?:the )?\\d{1,2}(?:st|nd|rd|th))`,
].join("|");
/** Not the start of a longer word or name: "sunny", "monday.com". */
const END = "(?![\\w]|[.-]\\w)";
const WHEN = [
  `(?:${CLOSE}|${TIME}),? (?:on )?(?:${DATE})${END}`,
  `(?:${DATE})${END}(?:,? (?:${CLOSE}|${TIME})${END})?`,
  `(?:${CLOSE}|${TIME})${END}`,
].join("|");
const LEAD =
  "(?:on or before|by|before|no later than|not later than|have until|(?:due(?: date)?|deadline)(?: is|:)?(?: on| by| before| at)?)";

/** "tomorrow by 5pm" and "by 5pm tomorrow". */
const LED = new RegExp(
  `(?<![\\w-])(?:(?:${DATE}),? (?:by|before) (?:${CLOSE}|${TIME})${END}|${LEAD} (?:${WHEN}))`,
  "gi",
);
/** In a question these need no "by": "Can you send it tomorrow?" */
const BARE = new RegExp(`(?<![\\w-])(?:today|tonight|tomorrow)${END}`, "i");
/** The writer's own promise ("I'll send it by Friday"), or something past. */
const NOT_ASKED =
  /\b(?:(?:i|we)(?:['\u2019]ll| will| shall| can|['\u2019]m going to| am going to|['\u2019]re going to| are going to)(?! (?:need|want|expect|have to have)\b)[^,;]*|(?:was|were|not) )$/i;
/** After a time: whose clock it is by. */
const CLOCK_OF = /^ ?\(?(?:UTC|GMT|Z|[A-Z]{1,4}[SD]?T|(?:eastern|central|mountain|pacific)\b)/;
const HAS_TIME = new RegExp(TIME, "i");

/**
 * The words that say until when, or undefined. `ask` is the question found in
 * the same text: what it says comes first.
 */
export function findDue(text: string, ask?: string): string | undefined {
  if (ask !== undefined) {
    const due = ledBy(ask);
    if (due !== undefined) return due;
  }
  for (const sentence of ownSentences(text)) {
    const due = ledBy(sentence);
    if (due !== undefined) return due;
  }
  return ask === undefined ? undefined : BARE.exec(ask)?.[0];
}

function ledBy(sentence: string): string | undefined {
  for (const match of sentence.matchAll(LED)) {
    // Only what stands close before it can turn it around.
    if (NOT_ASKED.test(sentence.slice(Math.max(0, match.index - 200), match.index))) continue;
    const words = match[0];
    if (!HAS_TIME.test(words) || !CLOCK_OF.test(sentence.slice(match.index + words.length))) {
      return words;
    }
    // A time on another clock: the day is all that is sure.
    const day = words.replace(new RegExp(`,? ?${TIME}(?: on)?`, "i"), "").trim();
    return new RegExp(DATE, "i").test(day) ? day.replace(/ (?:by|before)$/i, "") : "by today";
  }
  return undefined;
}

/**
 * Which day, or which moment, words from `findDue` mean in a message of `at`,
 * read in the time zone `zone`. Undefined when they name no day there is.
 */
export function dueDate(due: string, at: string, zone: string): string | undefined {
  const sent = Date.parse(at);
  if (Number.isNaN(sent)) return undefined;
  const now = wallClock(sent, zone);
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const words = oneLine(cutText(due, DUE_MAX)).toLowerCase();
  const time = timeOf(words);
  // A time has digits a date must not see.
  const named = dayOf(words.replace(new RegExp(TIME, "gi"), " "), today);
  if (named === null) return undefined;
  if (time === undefined) {
    const start = named === undefined ? today : named.day;
    // "Before Friday" is over when Friday begins, "before the end of Friday" is not.
    const before = /\bbefore\b/.test(words) && !/\bon or before\b/.test(words);
    const whole = named?.whole === true && !new RegExp(CLOSE).test(words);
    return dateText(before && whole ? start - DAY_MS : start);
  }
  // "By 5pm", written at six, is about tomorrow.
  const day = named?.day ?? (today + time < now ? today + DAY_MS : today);
  return new Date(wallToInstant(day + time, zone)).toISOString();
}

interface Named {
  readonly day: number;
  /** A day of its own, not the last one of a week or month. */
  readonly whole: boolean;
}

/** The day that is named, undefined for none, null for one that does not exist. */
function dayOf(words: string, today: number): Named | undefined | null {
  const whole = (day: number | undefined): Named | null =>
    day === undefined ? null : { day, whole: true };
  const now = new Date(today);
  const year = now.getUTCFullYear();

  const iso = /(\d{4})-(\d\d)-(\d\d)/.exec(words);
  if (iso) {
    const month = Number(iso[2]);
    if (month < 1 || month > 12) return null;
    return whole(calendarDay(Number(iso[1]), month - 1, Number(iso[3])));
  }

  const month =
    new RegExp(`\\b(?<month>${MONTH})\\.? (?<day>\\d{1,2})(?:\\D|$)`).exec(words) ??
    new RegExp(`\\b(?<day>\\d{1,2})(?:st|nd|rd|th)? (?:of )?(?<month>${MONTH})\\b`).exec(words);
  if (month?.groups) {
    const m = MONTHS.indexOf((month.groups.month ?? "").slice(0, 3));
    const d = Number(month.groups.day);
    const stated = /\b20\d\d\b/.exec(words);
    if (stated) return whole(calendarDay(Number(stated[0]), m, d));
    const earliest = today - OVERDUE_DAYS * DAY_MS;
    const days = [year - 1, year, year + 1].map((y) => calendarDay(y, m, d));
    return whole(days.find((day) => day !== undefined && day >= earliest));
  }

  const nth = /\b(\d{1,2})(?:st|nd|rd|th)\b/.exec(words);
  if (nth) {
    const next = [0, 1, 2].map((n) => calendarDay(year, now.getUTCMonth() + n, Number(nth[1])));
    return whole(next.find((day) => day !== undefined && day >= today));
  }

  if (/\btomorrow\b/.test(words)) return whole(today + DAY_MS);
  if (/\b(?:today|tonight)\b/.test(words)) return { day: today, whole: false };
  if (/\bmonth\b|\beom\b/.test(words)) {
    return { day: Date.UTC(year, now.getUTCMonth() + 1, 0), whole: false };
  }
  const weekday = now.getUTCDay();
  // Working weeks end on Friday.
  if (/\bweek\b|\beow\b/.test(words)) {
    return { day: today + ((5 - weekday + 7) % 7) * DAY_MS, whole: false };
  }
  const name = new RegExp(`\\b(next )?(${WEEKDAY})\\b`).exec(words);
  if (!name) return undefined;
  const wanted = WEEKDAYS.indexOf((name[2] ?? "").slice(0, 3));
  // "Next Friday" is the one of next week, and weeks begin on Monday.
  if (name[1]) return whole(today + (7 - ((weekday + 6) % 7) + ((wanted + 6) % 7)) * DAY_MS);
  return whole(today + ((wanted - weekday + 7) % 7) * DAY_MS);
}

/** Milliseconds into the day. */
function timeOf(words: string): number | undefined {
  const found = HAS_TIME.exec(words)?.[0];
  if (found === undefined) return undefined;
  const [, h, m, half] = /(\d{1,2})(?:[:.](\d\d))? ?([ap])?/.exec(found) ?? [];
  if (h === undefined) return DAY_MS / 2;
  const hour = Number(h);
  if (half !== undefined && (hour < 1 || hour > 12)) return undefined;
  const hours = half === undefined ? hour : (hour % 12) + (half === "p" ? 12 : 0);
  return (hours * 60 + Number(m ?? 0)) * 60_000;
}

/** Undefined for 30 February. `month` counts from 0 and may run into the next year. */
function calendarDay(year: number, month: number, day: number): number | undefined {
  const date = new Date(Date.UTC(year, month, day));
  return day >= 1 &&
    date.getUTCDate() === day &&
    (month < 0 || month > 11 || date.getUTCMonth() === month)
    ? date.getTime()
    : undefined;
}

const dateText = (day: number): string => new Date(day).toISOString().slice(0, 10);
