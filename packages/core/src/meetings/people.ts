import { z } from "zod";
import { oneLine, tidyText } from "../util/text.ts";

/**
 * Who was in a meeting, and whom a name means (F5). No model is asked: people
 * come from the calendar event, from who speaks in a transcript, and from a
 * line in the notes that lists them. Everything read here is untrusted data.
 * Design: DECISIONS.md "Action items out of a meeting (M5-T06, part 1)".
 */

export const meetingPersonSchema = z.object({
  /** The address when no name is known. */
  name: z.string().min(1),
  email: z.string().min(3).optional(),
  /** The owner of this workspace. */
  self: z.literal(true).optional(),
});
export type MeetingPerson = z.output<typeof meetingPersonSchema>;

const MAX_PEOPLE = 200;
const MAX_LINE = 300;

/** Words without case, accents, and punctuation, with one space between. */
export function foldWords(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, " $& ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const ADDRESS = /[^\s<>(),;:]+@[^\s<>(),;:]+/;

function nameWords(person: MeetingPerson): string[] {
  const at = person.name.indexOf("@");
  return foldWords(at > 0 ? person.name.slice(0, at) : person.name)
    .split(" ")
    .filter((w) => w !== "");
}

/**
 * The one person a name means. A part of a name counts ("Sam", "Sam L.") when
 * it fits one person only. More than is known of somebody does not: "Sam Lee"
 * is not surely the "Sam" who was there.
 */
export function matchPerson(
  said: string,
  people: readonly MeetingPerson[],
): MeetingPerson | "nobody" | "several" {
  const one = (found: readonly MeetingPerson[]) =>
    found.length > 1 ? "several" : (found[0] ?? "nobody");
  const address = ADDRESS.exec(said)?.[0].toLowerCase();
  if (address !== undefined) {
    return one(people.filter((p) => (p.email ?? p.name).toLowerCase() === address));
  }
  const words = foldWords(said)
    .split(" ")
    .filter((w) => w !== "");
  if (words.length === 0) return "nobody";
  const whole = people.filter((p) => nameWords(p).join(" ") === words.join(" "));
  if (whole.length > 0) return one(whole);
  // An initial alone names nobody.
  if (words.every((w) => /^[a-z]$/.test(w))) return "nobody";
  return one(people.filter((p) => partOf(words, nameWords(p))));
}

function partOf(words: readonly string[], name: string[]): boolean {
  const left = [...name];
  // Whole words first, so that an initial does not use one up.
  for (const w of [...words].sort((a, b) => b.length - a.length)) {
    const initial = /^[a-z]$/.test(w);
    const at = initial ? left.findIndex((n) => n.startsWith(w)) : left.indexOf(w);
    if (at < 0) return false;
    left.splice(at, 1);
  }
  return true;
}

const NAME_WORD = "(?:\\p{Lu}|\\p{Lo})[\\p{L}\\p{M}'\\u2019.-]*";
const PARTICLE = "(?:van|von|der|den|de|da|di|del|la|le|el|al|bin|ibn|dos)";
const NAME = `${NAME_WORD}(?: (?:${PARTICLE} ){0,2}${NAME_WORD}){0,3}`;
const STAMP = "\\d{1,2}:\\d\\d(?::\\d\\d)?(?:[.,]\\d{1,3})?(?: ?[AaPp][Mm])?";
/** `Sam Lee: hello`, `[10:02] Sam: hello`, `Sam Lee (10:02): hello`. */
const SPOKEN = new RegExp(
  `^(?:[[(]?${STAMP}[\\])]? ?-? ?)?(?<name>${NAME})(?: ?[[(][^\\])]{1,30}[\\])])?(?: ${STAMP})?:(?: |$)`,
  "u",
);
/** `Sam Lee 0:12` on a line of its own, with what was said below it. */
const SPEAKER_LINE = new RegExp(`^(?<name>${NAME}) [[(]?${STAMP}[\\])]?$`, "u");
const WHOLE_NAME = new RegExp(`^${NAME}$`, "u");

/** What stands before a colon and is nobody's name. */
const LABELS = new Set(
  (
    "action,actions,action item,action items,agenda,answer,attendees,date,deadline,decision," +
    "decisions,due,follow up,from,host,location,meeting,next steps,note,notes,owner,participants," +
    "people,present,question,recording,speaker,subject,summary,time,title,to,todo,to do,topic," +
    "transcript,unknown,unknown speaker,update,updates,what,when,where,who"
  ).split(","),
);

/** Who speaks in a transcript, from its labels. */
export function speakersIn(transcript: string): MeetingPerson[] {
  const names = new Map<string, MeetingPerson>();
  for (const raw of transcript.split("\n")) {
    const line = oneLine(raw.slice(0, MAX_LINE));
    const name = (SPOKEN.exec(line) ?? SPEAKER_LINE.exec(line))?.groups?.name;
    if (name === undefined || LABELS.has(foldWords(name))) continue;
    if (!names.has(foldWords(name))) names.set(foldWords(name), { name });
    if (names.size >= MAX_PEOPLE) break;
  }
  return [...names.values()];
}

const LISTED =
  /^[#*_\s-]*(?:attendees|participants|present|people|who was there)[*_\s]*:[*_\s]*(.*)$/i;
const BULLET = /^\s*(?:[-*\u2022]|\d{1,3}[.)])\s+(.+)$/;

/** Who the notes say was there: `Attendees: Sam, Lee`, or a list below such a line. */
export function peopleListed(notes: string): MeetingPerson[] {
  const lines = notes.split("\n").map((l) => l.slice(0, MAX_LINE * 10));
  const found: MeetingPerson[] = [];
  lines.forEach((line, i) => {
    const rest = LISTED.exec(line)?.[1];
    if (rest === undefined) return;
    const names = rest.trim() === "" ? listBelow(lines, i + 1) : rest.split(/[,;&]| and /);
    for (const n of names) {
      const person = personOf(n);
      if (person !== null && found.length < MAX_PEOPLE) found.push(person);
    }
  });
  return found;
}

function listBelow(lines: readonly string[], from: number): string[] {
  const start = lines[from]?.trim() === "" ? from + 1 : from;
  const names: string[] = [];
  for (const line of lines.slice(start)) {
    const name = BULLET.exec(line)?.[1];
    if (name === undefined) break;
    names.push(name);
  }
  return names;
}

function personOf(written: string): MeetingPerson | null {
  const email = ADDRESS.exec(written)?.[0];
  const name = oneLine(
    (email === undefined ? written : written.replace(email, " "))
      .replace(/\([^)]*\)/g, " ")
      .replace(/[[\]<>*_`@]/g, " "),
  ).replace(/\.$/, "");
  if (WHOLE_NAME.test(name)) return { name, ...(email === undefined ? {} : { email }) };
  return email === undefined ? null : { name: email, email };
}

/**
 * Adds who is not there yet. A name that could be somebody already there, or
 * one of several, adds nobody: a second "Sam" would look like an exact match.
 */
export function addPeople(
  people: readonly MeetingPerson[],
  more: readonly MeetingPerson[],
): MeetingPerson[] {
  const all = [...people];
  for (const p of more) {
    if (all.length >= MAX_PEOPLE) break;
    if (matchPerson(p.email ?? p.name, all) !== "nobody") continue;
    if (p.email !== undefined && matchPerson(p.name, all) !== "nobody") continue;
    all.push(p);
  }
  return all;
}

/** Marks the owner, by the names and addresses they go by. */
export function markSelf(people: readonly MeetingPerson[], me: readonly string[]): MeetingPerson[] {
  const mine = new Set(me.map((m) => matchPerson(m, people)));
  return people.map((p) => (mine.has(p) ? { ...p, self: true } : p));
}

const CUE = /^\s*(?:\d+:)?\d{1,2}:\d\d[.,]\d{3} +--> +(?:\d+:)?\d{1,2}:\d\d[.,]\d{3}/;

/** A transcript as lines of text. From a subtitle file (WebVTT, SRT) only names and words are kept. */
export function readTranscript(text: string): string {
  const tidy = tidyText(text);
  const lines = tidy.split("\n");
  if (!lines.some((l) => CUE.test(l))) return tidy;
  return lines
    .filter((l, i) => {
      if (l.trim() === "" || CUE.test(l) || (i === 0 && l.startsWith("WEBVTT"))) return false;
      // The number or name of a cue stands right above its times.
      const above = i === 0 || lines[i - 1]?.trim() === "" || /^WEBVTT/.test(lines[i - 1] ?? "");
      return !(above && CUE.test(lines[i + 1] ?? ""));
    })
    .map((l) =>
      l
        .replace(/<v(?:\.[^\s>]*)? ([^<>]{1,100})>/g, "$1: ")
        .replace(/<\/?[a-z][^<>]{0,100}>/g, "")
        .trim(),
    )
    .join("\n");
}
