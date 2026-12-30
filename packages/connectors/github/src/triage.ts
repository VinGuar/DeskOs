import {
  findDue,
  findQuestion,
  pageOf,
  type RawItem,
  type TriageNote,
  type TriageSignal,
  triageSender,
} from "@deskos/core";
import type { Mark } from "./marks.ts";

const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
const list = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.map(record).filter((e) => e !== undefined) : [];

/**
 * What an item asks of the owner (F4), by the marks it got when it was read
 * (`marks.ts`). A pull request, its reviews, and its open comments are one
 * matter. Closed ones ask nothing. Checks and deployments are for the pack.
 */
export function triageGitHub(item: RawItem): TriageNote | null {
  const note = noteOf(item);
  if (note === null || note.from_me) return note;
  // A review's own address is its pull request's and a fragment, which `pageOf` drops.
  const page = pageOf(record(item.data)?.html_url);
  return page === undefined ? note : { ...note, page };
}

function noteOf(item: RawItem): TriageNote | null {
  const data = record(item.data);
  const repository = text(data?.repository);
  const pull = item.kind === "pull_request" || item.kind === "issue";
  const number = pull ? data?.number : data?.pull_number;
  if (!data || !repository || typeof number !== "number") return null;
  const thread = `${repository.toLowerCase()}#${number}`;
  const marks: unknown[] = Array.isArray(data.me) ? data.me : [];
  const am = (mark: Mark) => marks.includes(mark);

  switch (item.kind) {
    case "pull_request":
    case "issue": {
      // Not `from_me`: its time is that of the last change, which others make too.
      if (data.state !== "open" || am("author")) return null;
      const signals: TriageSignal[] = [];
      if (am("reviewer")) signals.push("review_asked");
      if (am("assignee")) signals.push("assigned");
      if (am("named")) signals.push("names_me");
      // No `ask`: the questions in a description are mostly those of a form.
      return signals.length === 0 ? null : note(thread, signals, record(data.user)?.login);
    }
    case "review": {
      if (data.pull_state !== "open") return null;
      if (am("author")) return { thread, from_me: true, signals: [] };
      const signals: TriageSignal[] = [];
      if (am("pull_author") && data.answered !== true) {
        if (data.state === "CHANGES_REQUESTED") signals.push("on_my_work", "changes_asked");
        // The review around comments on lines has no words of its own.
        else if (data.state === "COMMENTED" && data.wordless !== true) signals.push("on_my_work");
      }
      if (am("named")) signals.push("names_me");
      if (signals.length === 0) return null;
      return note(thread, signals, record(data.user)?.login, text(data.body));
    }
    case "review.threads": {
      if (!am("pull_author")) return null;
      const threads = list(data.threads);
      const waiting = threads.filter((t) => t.answered !== true);
      if (waiting.length === 0) return null;
      const comments = list(data.comments);
      // The last word of each, newest first.
      const last = waiting
        .map((t) => comments.findLast((c) => c.thread === threads.indexOf(t)))
        .filter((c) => c !== undefined)
        .sort((a, b) => moment(b.at) - moment(a.at));
      const asking = last.find((c) => findQuestion(text(c.text) ?? "") !== undefined);
      const shown = asking ?? last[0];
      const { due, ...full } = note(
        thread,
        ["on_my_work", "unresolved"],
        shown ? shown.by : waiting[0]?.by,
        text(shown?.text),
      );
      // The item has the date of its newest comment: "tomorrow" in an older one is another day.
      return due === undefined || moment(shown?.at) !== moment(item.occurred_at)
        ? full
        : { ...full, due };
    }
    default:
      return null;
  }
}

function note(thread: string, signals: TriageSignal[], login: unknown, said = ""): TriageNote {
  const sender = triageSender(login, login);
  const ask = findQuestion(said);
  const due = findDue(said, ask);
  return {
    thread,
    signals: ask === undefined ? signals : [...signals, "question"],
    ...(sender === undefined ? {} : { sender }),
    ...(ask === undefined ? {} : { ask }),
    ...(due === undefined ? {} : { due }),
  };
}

const moment = (at: unknown): number => (typeof at === "string" && Date.parse(at)) || 0;
