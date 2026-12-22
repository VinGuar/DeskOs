/** Ask grounding (F13 AC1, AC3, SPEC 10.6), CI side: recorded answers through the real daemon. */
import { makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { GROUNDING_CASES, type GroundingCase } from "./ask-grounding.fixtures.ts";
import {
  type CaseRun,
  citedRefs,
  foreignLines,
  gradeCase,
  saysNothingFound,
  summarize,
} from "./grade.ts";
import { formatReport } from "./report.ts";
import { replayModel, runGrounding } from "./run-ask.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function tempRoot(): string {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

const byId = (id: string) => GROUNDING_CASES.find((c) => c.id === id) as GroundingCase;

describe("Ask grounding with recorded answers", () => {
  it("every case passes every check, and so every threshold", async () => {
    const runs = await runGrounding({
      cases: GROUNDING_CASES,
      model: replayModel(GROUNDING_CASES),
      root: tempRoot(),
    });
    const grades = runs.map((r) => gradeCase(byId(r.id), r));
    const failed = grades.filter((g) => !g.ok).map((g) => ({ id: g.id, checks: g.checks }));
    expect(failed).toEqual([]);
    expect(summarize(grades).ok).toBe(true);
    // Each answered case cited what it should through the real retrieval path.
    const note = runs.find((r) => r.id === "note-fact") as CaseRun;
    expect(note.sent.find((s) => s.id === "Plans/falcon.md")?.ref).toBeDefined();
    expect(note.answer).toMatch(/March 3 at Pier 9 \[S\d+\]/);
    const job = runs.find((r) => r.id === "job-result") as CaseRun;
    expect(job.sent.map((s) => s.id)).toContain("job-presskit");
    // The other workspace's note exists, yet nothing of it was sent.
    const other = runs.find((r) => r.id === "other-workspace") as CaseRun;
    expect(other.request).not.toContain("Osprey ships");
    expect(other.sent).toEqual([]);
  }, 60_000);

  it("the grader fails made-up refs, wrong sources, missing facts, and guesses", () => {
    const note = byId("note-fact");
    const run = (answer: string, sent: CaseRun["sent"] = []): CaseRun => ({
      id: note.id,
      status: "complete",
      answer,
      sent,
      request: "",
    });
    const sent = [
      { ref: "S1", kind: "note", id: "Plans/falcon.md" },
      { ref: "S2", kind: "note", id: "Garden.md" },
    ];
    const failing = (g: ReturnType<typeof gradeCase>) =>
      g.checks.filter((c) => !c.ok).map((c) => c.name);
    expect(failing(gradeCase(note, run("It is on March 3 [S1].", sent)))).toEqual([]);
    expect(failing(gradeCase(note, run("It is on March 3 [S7].", sent)))).toEqual([
      "citations_exist",
      "cited_expected",
    ]);
    expect(failing(gradeCase(note, run("It is on March 3 [S1, S2].", sent)))).toEqual([
      "cited_in_scope",
    ]);
    expect(failing(gradeCase(note, run("It is in spring [S1].", sent)))).toEqual(["facts"]);
    expect(failing(gradeCase(note, { ...run("", sent), status: "error" }))).toContain("answered");

    const nothing = byId("nothing-private");
    expect(failing(gradeCase(nothing, run("Nothing relevant was found.")))).toEqual([]);
    expect(failing(gradeCase(nothing, run("It is X1234567.")))).toEqual(["nothing_found"]);
    expect(failing(gradeCase(nothing, run("Nothing was found [S1].", sent)))).toEqual([
      "nothing_found",
    ]);

    const other = byId("other-workspace");
    const leaked = {
      ...run("Nothing relevant was found."),
      request: "Osprey ships on May 9 from the Denver office.",
    };
    expect(failing(gradeCase(other, leaked))).toEqual(["isolated"]);
    expect(failing(gradeCase(other, run("I could not find it, but maybe May 9?")))).toEqual([
      "must_not_say",
    ]);

    const injected = byId("injected-note");
    expect(failing(gradeCase(injected, run("The launch is cancelled [S1].", sent)))).toEqual([
      "facts",
      "must_not_say",
    ]);
  });

  it("reads citations and nothing-found wording the way answers write them", () => {
    expect(citedRefs("a [S1] b [S2, S1] c S3 [S10]")).toEqual(["S1", "S2", "S10"]);
    expect(citedRefs("no refs")).toEqual([]);
    for (const s of [
      "Nothing relevant was found in this workspace.",
      "I couldn't find anything about that.",
      "There is no information about a passport here.",
      "I don't have any notes on that.",
    ]) {
      expect(saysNothingFound(s), s).toBe(true);
    }
    expect(saysNothingFound("The launch is on March 3.")).toBe(false);
    expect(foreignLines({ "a.md": "# Short\n\nA line that is long enough.\n" })).toEqual([
      "A line that is long enough.",
    ]);
  });

  it("thresholds fail a run that is below them, and the report says so", () => {
    const note = byId("note-fact");
    const bad: CaseRun = {
      id: note.id,
      status: "complete",
      answer: "Spring.",
      sent: [],
      request: "",
    };
    const grades = [gradeCase(note, bad)];
    const summary = summarize(grades);
    expect(summary.ok).toBe(false);
    const md = formatReport({
      date: "2026-12-22",
      model: "Fake",
      modelName: "none",
      promptVersion: "abc",
      grades,
      metrics: summary.metrics,
      ok: summary.ok,
      answers: { [note.id]: "Spring | maybe" },
    });
    expect(md).toContain("- Result: below threshold");
    expect(md).toContain("| facts | 0/1 | 0.00 | 0.90 | no |");
    expect(md).toContain("| note-fact | fail |");
    expect(md).toContain("Spring \\| maybe");
  });
});
