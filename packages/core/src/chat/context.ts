import { z } from "zod";
import { defineExtensionPoint } from "../packs/extension-points.ts";

/**
 * Where Ask's workspace data comes from (F13, M2b-T02). Core contributes
 * sources for notes, work items, and jobs; packs and connectors add their
 * own through `chatContextSourcePoint`. Everything a source returns is
 * untrusted data: it goes into delimited prompt sections and can never
 * add tools or change what the chat may do. Design: DECISIONS.md "Ask
 * context sources (M2b-T02)".
 */

/** Kinds are lowercase words, so they are safe inside a prompt tag. Packs prefix theirs (`swe.change`). */
export const CONTEXT_KIND = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)?$/;

/** Longest item id: a connector's item is `<connector id>/<source id>`, up to 40 + 1 + 512. */
export const CONTEXT_ID_MAX = 600;

export interface ContextQuery {
  /** The owner's question as typed. */
  text: string;
  /** Search words from the question (and the previous question, for follow-ups), stop words removed. */
  terms: readonly string[];
  /** Most items this source should return. */
  limit: number;
}

export interface ContextItem {
  /** What it is, matching one of the source's `kinds`. */
  kind: string;
  /** Its id within the kind: what a citation opens. */
  id: string;
  title: string;
  /** The data itself, as plain text. */
  text: string;
  /**
   * `match`: found by the question's words. `recent`: background (open work,
   * latest jobs) so planning questions have something to work from.
   */
  relevance: "match" | "recent";
  /** Higher is more relevant. Matches 0.5 to 1, recent items below 0.5. */
  score: number;
}

/** Where a citation leads in the UI. `view` is a UI route name; `id` what to open there. */
export interface ContextTarget {
  kind: string;
  id: string;
  title: string;
  view: string;
}

/** Where a reply to an item goes: a connector and the address it drafts to. */
export interface ReplyTarget {
  /** Connector id in this workspace. */
  connector: string;
  /** Dotted draft and act type, for example `message.reply`. */
  type: string;
  /** Address within the connector. */
  target: string;
}

export interface ChatContextSource {
  /** Shown to the owner in "sent to the model" lists. */
  readonly label: string;
  /** Kinds of item this source returns and can resolve. */
  readonly kinds: readonly string[];
  search(query: ContextQuery, signal: AbortSignal): Promise<ContextItem[]>;
  /** The original item, or null if it is gone. */
  resolve(kind: string, id: string): Promise<ContextTarget | null>;
  /**
   * Where a reply to this item would be drafted, or null if it takes none.
   * Optional: sources whose items cannot be answered (notes, jobs) leave it out.
   */
  replyTarget?(kind: string, id: string): Promise<ReplyTarget | null>;
}

export const chatContextSourcePoint = defineExtensionPoint(
  "chat-context-source",
  z.custom<ChatContextSource>(
    (v) =>
      typeof v === "object" &&
      v !== null &&
      typeof (v as ChatContextSource).label === "string" &&
      (v as ChatContextSource).label.length > 0 &&
      Array.isArray((v as ChatContextSource).kinds) &&
      (v as ChatContextSource).kinds.length > 0 &&
      (v as ChatContextSource).kinds.every((k) => typeof k === "string" && CONTEXT_KIND.test(k)) &&
      typeof (v as ChatContextSource).search === "function" &&
      typeof (v as ChatContextSource).resolve === "function" &&
      ((v as ChatContextSource).replyTarget === undefined ||
        typeof (v as ChatContextSource).replyTarget === "function"),
    { message: "a chat context source needs label, kinds, search, and resolve" },
  ),
);

/** Common words that would match everything. English only for now. */
const STOP_WORDS = new Set(
  (
    "a about above after again all am an and any are as at be been before being below between both but by " +
    "can could did do does doing done down during each few for from further had has have having he her here " +
    "hers him his how i if in into is it its itself just me more most my myself no nor not now of off on once " +
    "only or other our ours out over own same she should so some such than that the their them then there " +
    "these they this those through to too under until up very was we were what when where which while who " +
    "whom why will with would you your yours tell show give get got any anything something thing things " +
    "please want need know think say said today yesterday tomorrow week"
  ).split(" "),
);

/** Lowercase, accents folded, so "Résumé" and "resume" are one word. */
export function foldWord(word: string): string {
  return word.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Search words: letters and digits, folded, at least two characters, no stop words, no repeats. */
export function queryTerms(...texts: readonly string[]): string[] {
  const out: string[] = [];
  for (const text of texts) {
    for (const raw of text.match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) ?? []) {
      const w = foldWord(raw);
      if (w.length < 2 || STOP_WORDS.has(w) || out.includes(w)) continue;
      out.push(w);
      if (out.length >= 24) return out;
    }
  }
  return out;
}

/** How many of `terms` appear in `text` (folded), as a fraction. */
export function termOverlap(terms: readonly string[], text: string): number {
  if (terms.length === 0) return 0;
  const hay = foldWord(text);
  let found = 0;
  for (const t of terms) if (hay.includes(t)) found++;
  return found / terms.length;
}

/** One piece of data chosen for a question, with the ref the model cites it by. */
export interface SelectedContext extends ContextItem {
  ref: string;
  /** The source's label. */
  source: string;
  /** The text was cut to fit. */
  cut: boolean;
}

export interface ContextBudget {
  /** All data text together. */
  totalChars: number;
  /** One item's text. */
  itemChars: number;
  maxItems: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = Object.freeze({
  totalChars: 16_000,
  itemChars: 3_000,
  maxItems: 24,
});

/**
 * Picks the most relevant items that fit the budget: highest score first
 * (ties keep source order), each cut to `itemChars`, skipping any that would
 * overflow the total. Duplicates (same kind and id) count once. Refs are S1,
 * S2, ... in the order chosen.
 */
export function selectContext(
  found: readonly { source: string; item: ContextItem }[],
  budget: ContextBudget = DEFAULT_CONTEXT_BUDGET,
): SelectedContext[] {
  const ordered = found
    .map((f, i) => ({ ...f, i }))
    .sort((a, b) => b.item.score - a.item.score || a.i - b.i);
  const seen = new Set<string>();
  const out: SelectedContext[] = [];
  let used = 0;
  for (const { source, item } of ordered) {
    if (out.length >= budget.maxItems) break;
    const key = `${item.kind}\u0000${item.id}`;
    if (seen.has(key)) continue;
    const cut = item.text.length > budget.itemChars;
    const text = cut ? `${item.text.slice(0, budget.itemChars)}\n[cut]` : item.text;
    const size = text.length + item.title.length;
    if (used + size > budget.totalChars) continue;
    seen.add(key);
    used += size;
    out.push({ ...item, text, cut, source, ref: `S${out.length + 1}` });
  }
  return out;
}

/** Refs the answer cites, in first-mention order, limited to those that were sent. */
export function citedRefs(answer: string, sent: readonly { ref: string }[]): string[] {
  const known = new Set(sent.map((s) => s.ref));
  const out: string[] = [];
  // [S1], [S1, S3], [S2][S4]
  for (const group of answer.matchAll(/\[((?:S\d{1,3})(?:\s*,\s*S\d{1,3})*)\]/g)) {
    for (const ref of (group[1] ?? "").split(",").map((r) => r.trim())) {
      if (known.has(ref) && !out.includes(ref)) out.push(ref);
    }
  }
  return out;
}
