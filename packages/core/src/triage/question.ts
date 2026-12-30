import { cutText, oneLine } from "../util/text.ts";

/** Longest ask shown; of a longer one the end stays, where the question is. */
export const ASK_MAX = 200;
/** More than any connector keeps of a text. */
const MAX_SCANNED = 20_000;

/** Where the words of an earlier message begin, as mail programs write it (in English). */
const EARLIER = /^\s*(?:-{2,}\s*(?:original|forwarded) message\b|on\s.{5,300}\swrote:\s*$)/i;
const SENTENCE_END = /(?<=[.!?\u061f]["')\]]{0,3})\s+|(?<=[\u3002\uff01\uff1f])/u;
const ASKS = /[?\u061f\uff1f][!?]{0,5}["')\]]{0,3}$/u;

/**
 * The question in a text, in the writer's words, or undefined. Only what ends
 * in a question mark counts, so it works in any language that has one. Of
 * several the longest: "How are you?" is seldom the one that matters. Quoted
 * lines, code, signatures, and earlier messages are not the writer asking.
 */
export function findQuestion(text: string): string | undefined {
  let best: string | undefined;
  for (const sentence of ownSentences(text)) {
    if (!ASKS.test(sentence) || !/[\p{L}\p{N}]/u.test(sentence)) continue;
    // An address that ends in a question mark asks nothing.
    if (sentence.slice(sentence.lastIndexOf(" ") + 1).includes("://")) continue;
    if (best === undefined || sentence.length > best.length) best = sentence;
  }
  return best === undefined ? undefined : cutAsk(best);
}

/** What the writer says themselves, sentence by sentence, each on one line. */
export function* ownSentences(text: string): Generator<string> {
  for (const line of ownLines(cutText(text, MAX_SCANNED))) {
    for (const piece of line.split(SENTENCE_END)) yield oneLine(piece);
  }
}

/** What the writer says themselves: no quoted lines, code, signature, or earlier messages. */
export function ownLines(text: string): string[] {
  const lines = text.split("\n");
  const own: string[] = [];
  let code = false;
  for (const [i, line] of lines.entries()) {
    const next = lines[i + 1] ?? "";
    if (line.trimStart().startsWith("```")) {
      code = !code;
      continue;
    }
    if (code || line.trimStart().startsWith(">")) continue;
    // "On Monday Sam <sam@example.com> wrote:" is often broken over two lines.
    const joined = line.length + next.length < 400 ? `${line} ${next}` : line;
    if (line === "-- " || EARLIER.test(line)) break;
    if (/^\s*on\s/i.test(line) && EARLIER.test(joined)) break;
    if (/^\s*from:\s/i.test(line) && /^\s*(?:sent|date|to):\s/i.test(next)) break;
    own.push(line);
  }
  return own;
}

function cutAsk(sentence: string): string {
  if (sentence.length <= ASK_MAX) return sentence;
  // Without half a character at the start.
  return `...${sentence.slice(3 - ASK_MAX).replace(/^[\uDC00-\uDFFF]/, "")}`;
}
