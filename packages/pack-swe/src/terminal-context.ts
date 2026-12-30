import {
  type ContextProvider,
  type ContextSubject,
  cutText,
  type ProvidedFact,
  type TerminalRecord,
  type TerminalView,
} from "@deskos/core";
import { branchMatcher } from "./git-context.ts";

const MAX_COMMANDS = 3;
const MAX_COMMAND_CHARS = 200;
const MAX_LINES = 5;
const MAX_LINE_CHARS = 200;

/**
 * The last commands about a work item: those run while a branch of its was
 * checked out. With none, an item in progress gets the last ones of the
 * workspace, and the label claims no more. Design: DECISIONS.md "Terminal
 * history (M5-T01, part 3a)".
 */
export class TerminalContextProvider implements ContextProvider {
  readonly label = "Terminal";
  readonly #terminal: TerminalView;

  constructor(terminal: TerminalView) {
    this.#terminal = terminal;
  }

  watch(changed: () => void): () => void {
    return this.#terminal.subscribe(changed);
  }

  async collect(subject: ContextSubject): Promise<ProvidedFact[]> {
    const all = await this.#terminal.list();
    const about = branchMatcher(subject);
    const own = all.filter((r) => r.checkout !== null && about(r.checkout));
    if (own.length > 0) return facts(own, "Command", "item");
    return subject.status === "in_progress" ? facts(all, "Last command here", "workspace") : [];
  }
}

/** Of a command run again and again, only the last time. */
function facts(
  records: readonly TerminalRecord[],
  label: string,
  activity: "item" | "workspace",
): ProvidedFact[] {
  const latest = new Map<string, TerminalRecord>();
  for (const r of records) {
    const key = `${r.folder}\n${r.command}`;
    if (!latest.has(key)) latest.set(key, r);
    if (latest.size === MAX_COMMANDS) break;
  }
  return [...latest.values()].map((r, i) => ({
    label,
    value: told(r, i === 0),
    observed_at: r.ended_at,
    activity,
  }));
}

/** What it printed is told for the last command, and for one that failed. */
function told(r: TerminalRecord, isLast: boolean): string {
  const failed = r.exit_code !== null && r.exit_code !== 0;
  const notes = [
    ...(failed ? [`failed with code ${r.exit_code}`] : r.exit_code === 0 ? ["worked"] : []),
    ...(r.folder === "" ? [] : [`in ${r.folder}`]),
  ];
  const head = `${short(r.command, MAX_COMMAND_CHARS)}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`;
  if (r.output === null || !(isLast || failed)) return head;
  const lines = r.output.split("\n").filter((l) => l.trim() !== "");
  return [head, ...lines.slice(-MAX_LINES).map((l) => short(l, MAX_LINE_CHARS))].join("\n");
}

const short = (text: string, max: number) =>
  text.length > max ? `${cutText(text, max)}...` : text;
