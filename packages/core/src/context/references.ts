import { queryTerms } from "../chat/context.ts";
import type { ContextSubject } from "./provider.ts";

/** What a work item names, read from its fields and its text. */
export interface References {
  /** Ids as written: a note's, or `<connector>/<source id>` for a synced item. */
  readonly ids: readonly string[];
  /** Targets of `[[wikilinks]]`. */
  readonly notes: readonly string[];
  /** https addresses of one thing. The front page of a site is left out. */
  readonly links: readonly string[];
  /** The words of the title, or none when it has too few to go by. */
  readonly words: readonly string[];
}

const MAX_LINKS = 10;
const MAX_NOTES = 100;
/** One word in common says nothing. */
const MIN_WORDS = 2;

const WIKILINK = /\[\[([^[\]|#\n]{1,300})(?:[|#][^[\]\n]{0,300})?\]\]/g;
const ADDRESS = /\bhttps:\/\/[^\s<>"'`()[\]{}|\\]{1,2000}/gi;

const wikilinks = (text: string): string[] =>
  [...text.matchAll(WIKILINK)].map((m) => (m[1] as string).trim()).filter((t) => t !== "");

/** One spelling for an address: no closing punctuation or slash. Null: not one thing's address. */
export function tidyLink(address: string): string | null {
  const bare = address.replace(/[.,;:!?*_~]{1,20}$/, "");
  try {
    const url = new URL(bare);
    if (url.protocol !== "https:" || (url.pathname === "/" && url.search === "")) return null;
    return url.href.replace(/\/$/, "");
  } catch {
    return null;
  }
}

export function referencesOf(subject: ContextSubject): References {
  const { source, source_ref: ref, links = [] } = subject.item;
  const fields = [...links, ...(ref === undefined ? [] : [ref])];
  const plain = fields.filter((f) => !f.includes("[[") && !/^https?:/i.test(f));
  const everything = [...fields, subject.body].join("\n");
  const addresses = [...everything.matchAll(ADDRESS)]
    .map((m) => tidyLink(m[0]))
    .filter((l): l is string => l !== null);
  const words = queryTerms(subject.title);
  return {
    ids: unique([...plain, ...(source && ref ? [`${source}/${ref}`] : [])]),
    notes: unique(wikilinks(everything)).slice(0, MAX_NOTES),
    links: unique(addresses).slice(0, MAX_LINKS),
    words: words.length < MIN_WORDS ? [] : words,
  };
}

/** True when a `[[wikilink]]` target means this note: its path, file name, or id. */
export function targetIsNote(target: string, note: { path: string; id?: string }): boolean {
  if (target === note.id) return true;
  const wanted = bareName(target);
  const own = bareName(note.path);
  return wanted === own || wanted === own.slice(own.lastIndexOf("/") + 1);
}

/** True when a field that holds an id or a `[[wikilink]]` means this note. */
export function fieldNamesNote(field: unknown, note: { path: string; id: string }): boolean {
  if (typeof field !== "string") return false;
  return field === note.id || wikilinks(field).some((t) => targetIsNote(t, note));
}

/**
 * True when the text holds this address, not only the start of a longer one:
 * `/items/1` is not in `/items/12` or `/items/1/more`, but it is in `/items/1#note`.
 */
export function textHasLink(text: string, link: string): boolean {
  const hay = text.toLowerCase();
  const needle = link.toLowerCase();
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) {
    if (
      !/^(?:[\p{L}\p{N}_%=&-]|[./:]+[\p{L}\p{N}_%-])/u.test(
        hay.slice(at + needle.length, at + needle.length + 20),
      )
    ) {
      return true;
    }
  }
  return false;
}

const bareName = (p: string): string => p.replace(/\\/g, "/").replace(/\.md$/i, "").toLowerCase();
const unique = (all: readonly string[]): string[] => [...new Set(all)];
