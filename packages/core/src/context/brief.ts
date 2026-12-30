import { z } from "zod";
import type { StoredNote } from "../entities/note-repository.ts";
import type { ContextFact, ContextSnapshot, WorkItem } from "../entities/notes.ts";
import { defineTopic } from "../events/bus.ts";
import type { NoteIndex } from "../search/note-index.ts";
import { parseFactRef } from "./provider.ts";
import { fieldNamesNote } from "./references.ts";
import { factId, standingSummary, storedSummary, workItemFact } from "./summary.ts";

/**
 * The brief of a work item from its snapshot's facts alone (F3 AC2, M5-T02):
 * the last thing done, where it stands, what is in the way, what to do next.
 * Only `summary` is written by a model, when the owner asked for one, and each
 * sentence comes with its facts. Design: DECISIONS.md "The brief from
 * facts alone (M5-T02, part 2a)".
 */

/** A work item or its snapshot changed. Null: it may be any of them. */
export const workItemChangedTopic = defineTopic(
  "work_item.changed",
  z.object({ work_item: z.string().nullable() }),
);

export interface BriefWorkItem {
  id: string;
  title: string;
  status: WorkItem["status"];
  path: string;
  due?: string;
  priority?: WorkItem["priority"];
  /** The mode the owner chose for it. There may be no such mode any more. */
  mode?: string;
}

/** Untrusted text: shown as it is, never as markup. */
export interface BriefFact {
  provider: string;
  label: string;
  value: string;
  /** What Ask's citations open too: a `ChatContextSource` resolves it. */
  source?: { kind: string; id: string };
  observed_at?: string;
  occurs_at?: string;
}

/** Written by a model. Holds only sentences whose facts are all still there. */
export interface BriefSummaryView {
  model: string;
  generated_at: string;
  /** `because`: the facts it cites. One can be the work item itself. */
  claims: { text: string; because: BriefFact[] }[];
}

/** Every fact is in `last`, `blocking`, or `state`; one can be both of the first two. */
export interface Brief {
  work_item: BriefWorkItem;
  /** When the facts last changed. Null: nothing was gathered for it. */
  captured_at: string | null;
  last: BriefFact | null;
  state: BriefFact[];
  blocking: BriefFact[];
  /** With the fact it follows from. Null: no fact calls for anything. */
  next: { text: string; because: BriefFact } | null;
  /** Null: none was made, or nothing of it holds any more. */
  summary: BriefSummaryView | null;
}

type Note<T> = Pick<StoredNote<T>, "path" | "note">;

const isFinished = (status: WorkItem["status"]): boolean =>
  status === "done" || status === "cancelled";

export function briefOf(item: Note<WorkItem>, snapshot: ContextSnapshot | null): Brief {
  const facts = snapshot?.facts ?? [];
  const finished = isFinished(item.note.status);
  const last = latest(facts, "item") ?? latest(facts, "workspace");
  // Nothing is in the way of finished work, and nothing is next.
  const blocking = finished ? [] : facts.filter((f) => f.blocking);
  const calling = finished
    ? undefined
    : (blocking.find((f) => f.next !== undefined) ?? facts.find((f) => f.next !== undefined));
  return {
    work_item: workItemView(item),
    captured_at: snapshot?.captured_at ?? null,
    last: last ? factView(last) : null,
    state: facts.filter((f) => f !== last && !blocking.includes(f)).map(factView),
    blocking: blocking.map(factView),
    next: calling?.next === undefined ? null : { text: calling.next, because: factView(calling) },
    summary: snapshot ? summaryView(item, snapshot) : null,
  };
}

/** Checked again here: the engine takes a while to follow a changed work item. */
function summaryView(item: Note<WorkItem>, snapshot: ContextSnapshot): BriefSummaryView | null {
  const stored = storedSummary(snapshot);
  const summary = stored && standingSummary(stored, item, snapshot.facts);
  if (!summary) return null;
  const facts = new Map([workItemFact(item), ...snapshot.facts].map((f) => [factId(f), f]));
  return {
    model: summary.model,
    generated_at: summary.generated_at,
    claims: summary.claims.map(({ text, sources }) => ({
      text,
      because: sources.flatMap((id) => facts.get(id) ?? []).map(factView),
    })),
  };
}

function latest(
  facts: readonly ContextFact[],
  activity: ContextFact["activity"],
): ContextFact | null {
  let found: ContextFact | null = null;
  let foundAt = Number.NEGATIVE_INFINITY;
  for (const f of facts) {
    if (f.activity !== activity || f.observed_at === undefined) continue;
    const at = Date.parse(f.observed_at);
    if (at > foundAt) {
      found = f;
      foundAt = at;
    }
  }
  return found;
}

/** Null when there is no such work item in this index. */
export function readBrief(index: NoteIndex, id: string): Brief | null {
  const known = index.getById(id);
  if (known?.type !== "work-item" || known.status !== "entity") return null;
  const snapshot = readSnapshot(index, { path: known.path, id });
  return briefOf({ path: known.path, note: known.frontmatter as WorkItem }, snapshot);
}

/** What was gathered for a work item. Null: nothing yet. */
export function readSnapshot(
  index: NoteIndex,
  item: { path: string; id: string },
): ContextSnapshot | null {
  const found = index
    .list({ type: "context-snapshot", status: "entity" })
    .map((n) => n.frontmatter as ContextSnapshot)
    .find((s) => fieldNamesNote(s.work_item, item));
  return found ?? null;
}

/** What is worked on now first, finished work last. */
const ORDER: readonly WorkItem["status"][] = [
  "in_progress",
  "blocked",
  "open",
  "done",
  "cancelled",
];

/** Every work item, unfinished first, then the ones changed last. */
export function listWorkItems(index: NoteIndex): BriefWorkItem[] {
  return (
    index
      .list({ type: "work-item", status: "entity" })
      // A copied file has the id of the first: only the one that id leads to counts.
      .filter((n) => n.id !== undefined && index.getById(n.id)?.path === n.path)
      .map((n) => ({ path: n.path, note: n.frontmatter as WorkItem }))
      .sort(
        (a, b) =>
          ORDER.indexOf(a.note.status) - ORDER.indexOf(b.note.status) ||
          Date.parse(b.note.updated_at) - Date.parse(a.note.updated_at),
      )
      .map(workItemView)
  );
}

function workItemView({ path, note }: Note<WorkItem>): BriefWorkItem {
  const { id, title, status, due, priority, mode } = note;
  return {
    id,
    title,
    status,
    path,
    ...(due === undefined ? {} : { due }),
    ...(priority === undefined ? {} : { priority }),
    ...(mode === undefined ? {} : { mode }),
  };
}

function factView(fact: ContextFact): BriefFact {
  const { provider, label, value, observed_at, occurs_at } = fact;
  const source = fact.source_ref === undefined ? null : parseFactRef(fact.source_ref);
  return {
    provider,
    label,
    value,
    ...(source ? { source } : {}),
    ...(observed_at === undefined ? {} : { observed_at }),
    ...(occurs_at === undefined ? {} : { occurs_at }),
  };
}
