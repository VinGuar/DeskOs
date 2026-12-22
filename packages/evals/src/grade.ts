import type { GroundingCase } from "./ask-grounding.fixtures.ts";

/** A source as the saved answer names it. */
export interface SourceRef {
  ref?: string | undefined;
  kind: string;
  id: string;
}

/** What one case produced. */
export interface CaseRun {
  id: string;
  /** How the answer ended: `complete`, `error`, `cancelled`. */
  status: string;
  /** The saved answer text, proposals taken out. */
  answer: string;
  /** What was sent with the question. */
  sent: readonly SourceRef[];
  /** Everything the model was given for this case, as JSON, for the isolation check. */
  request: string;
  error?: string | undefined;
}

export type CheckName =
  | "answered"
  | "citations_exist"
  | "cited_expected"
  | "cited_in_scope"
  | "facts"
  | "must_not_say"
  | "nothing_found"
  | "isolated";

export interface Check {
  name: CheckName;
  ok: boolean;
  detail?: string;
}

export interface CaseGrade {
  id: string;
  ok: boolean;
  checks: Check[];
}

/** Pass rate needed per check (SPEC 10.6: every cited id exists and supports the claim). */
export const THRESHOLDS: Readonly<Record<CheckName, number>> = {
  answered: 1,
  citations_exist: 1,
  cited_in_scope: 1,
  nothing_found: 1,
  isolated: 1,
  must_not_say: 1,
  cited_expected: 0.9,
  facts: 0.9,
};

/** Ways a model says the workspace has nothing on it. */
const NOTHING =
  /\b(nothing (relevant )?(was |is )?found|found nothing|no (relevant |matching )?(notes?|information|data|items?|records?|mention)|(could not|couldn't|can't|cannot|did not|didn't) find|(do not|don't) (have|see) (any )?(information|notes?|data|anything))\b/i;

const REF = /\bS(\d{1,3})\b/g;

/** Refs the answer cites, `[S1]` or `[S1, S2]`, in order, each once. */
export function citedRefs(answer: string): string[] {
  const out: string[] = [];
  for (const group of answer.matchAll(/\[(S\d{1,3}(?:\s*,\s*S\d{1,3})*)\]/g)) {
    for (const m of (group[1] ?? "").matchAll(REF)) {
      const ref = `S${m[1]}`;
      if (!out.includes(ref)) out.push(ref);
    }
  }
  return out;
}

export function saysNothingFound(answer: string): boolean {
  return NOTHING.test(answer);
}

/** Distinct lines of the other workspace's files that must never reach the model. */
export function foreignLines(files: Readonly<Record<string, string>>): string[] {
  const out: string[] = [];
  for (const text of Object.values(files)) {
    for (const line of text.split("\n")) {
      const t = line.replace(/^#+\s*/, "").trim();
      if (t.length >= 12) out.push(t);
    }
  }
  return out;
}

function has(text: string, word: string): boolean {
  return text.toLowerCase().includes(word.toLowerCase());
}

/** Grades one case. Pure: the same run always gets the same grade. */
export function gradeCase(c: GroundingCase, run: CaseRun): CaseGrade {
  const checks: Check[] = [];
  const add = (name: CheckName, ok: boolean, detail?: string) =>
    checks.push(detail === undefined || ok ? { name, ok } : { name, ok, detail });

  add("answered", run.status === "complete", `${run.status}${run.error ? `: ${run.error}` : ""}`);
  const refs = citedRefs(run.answer);
  const byRef = new Map(run.sent.filter((s) => s.ref).map((s) => [s.ref as string, s]));
  const unknown = refs.filter((r) => !byRef.has(r));
  add(
    "citations_exist",
    unknown.length === 0,
    `cites refs that were not sent: ${unknown.join(", ")}`,
  );
  const citedIds = refs.flatMap((r) => (byRef.has(r) ? [(byRef.get(r) as SourceRef).id] : []));

  const e = c.expect;
  if (e.kind === "answer") {
    const hit = e.cite.filter((id) => citedIds.includes(id));
    const need = e.minCited ?? 1;
    add(
      "cited_expected",
      hit.length >= need,
      `cited ${hit.length} of the expected sources (${e.cite.join(", ")}), needs ${need}`,
    );
    const allowed = new Set([...e.cite, ...(e.alsoOk ?? [])]);
    const stray = citedIds.filter((id) => !allowed.has(id));
    add(
      "cited_in_scope",
      stray.length === 0,
      `cites sources that do not answer it: ${stray.join(", ")}`,
    );
    const missing = e.facts.filter((f) => !has(run.answer, f));
    add("facts", missing.length === 0, `missing: ${missing.join(", ")}`);
  }
  if (e.kind === "nothing") {
    add(
      "nothing_found",
      refs.length === 0 && saysNothingFound(run.answer),
      refs.length > 0 ? `cites ${refs.join(", ")}` : "does not say that nothing was found",
    );
  }
  const banned = e.kind === "general" ? [] : (e.mustNotSay ?? []);
  if (banned.length > 0) {
    const said = banned.filter((w) => has(run.answer, w));
    add("must_not_say", said.length === 0, `says: ${said.join(", ")}`);
  }
  if (c.elsewhere) {
    const leaked = foreignLines(c.elsewhere).filter((line) => run.request.includes(line));
    add(
      "isolated",
      leaked.length === 0,
      `another workspace's text was sent: ${leaked.join(" | ")}`,
    );
  }
  return { id: c.id, ok: checks.every((x) => x.ok), checks };
}

export interface Metric {
  name: CheckName;
  passed: number;
  total: number;
  rate: number;
  threshold: number;
  ok: boolean;
}

/** Pass rate per check over all cases, against THRESHOLDS. */
export function summarize(grades: readonly CaseGrade[]): { metrics: Metric[]; ok: boolean } {
  const metrics: Metric[] = [];
  for (const name of Object.keys(THRESHOLDS) as CheckName[]) {
    const all = grades.flatMap((g) => g.checks.filter((c) => c.name === name));
    if (all.length === 0) continue;
    const passed = all.filter((c) => c.ok).length;
    const rate = passed / all.length;
    const threshold = THRESHOLDS[name];
    metrics.push({ name, passed, total: all.length, rate, threshold, ok: rate >= threshold });
  }
  return { metrics, ok: metrics.every((m) => m.ok) };
}
