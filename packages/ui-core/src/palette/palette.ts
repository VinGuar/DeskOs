export interface PaletteCommand {
  id: string;
  title: string;
  /** Extra words that should find this command. */
  keywords?: readonly string[];
  /** Shown on the right, for example a key combo. */
  hint?: string;
  run(): void | Promise<void>;
}

/**
 * Score of `query` as an in-order subsequence of `text`, or -1 if it is not
 * one. Rewards matches at word starts and runs of consecutive letters.
 */
export function matchScore(text: string, query: string): number {
  const t = text.toLowerCase();
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (q.length === 0) return 0;
  let score = 0;
  let ti = 0;
  let run = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found === -1) return -1;
    const wordStart = found === 0 || /[\s\-_./]/.test(t[found - 1] as string);
    run = found === ti ? run + 1 : 1;
    score += 1 + (wordStart ? 3 : 0) + (run > 1 ? 2 : 0);
    ti = found + 1;
  }
  // Shorter texts with the same matches rank higher.
  return score - t.length / 100;
}

/** Commands matching the query, best first. Ties keep the original order. */
export function filterCommands(
  commands: readonly PaletteCommand[],
  query: string,
): PaletteCommand[] {
  if (query.trim().length === 0) return [...commands];
  return commands
    .map((command, index) => {
      const fields = [command.title, ...(command.keywords ?? [])];
      const score = Math.max(...fields.map((f) => matchScore(f, query)));
      return { command, index, score };
    })
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.command);
}
