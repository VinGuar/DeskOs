import type { CaseGrade, Metric } from "./grade.ts";

export interface ReportInput {
  date: string;
  model: string;
  modelName: string;
  promptVersion: string;
  grades: readonly CaseGrade[];
  metrics: readonly Metric[];
  ok: boolean;
  answers: Readonly<Record<string, string>>;
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

/** The `docs/evals/<date>.md` page for one grounding run. */
export function formatReport(r: ReportInput): string {
  const lines = [
    `# Ask grounding eval, ${r.date}`,
    "",
    `- Model: ${r.model} (${r.modelName})`,
    `- System prompt version: ${r.promptVersion}`,
    `- Cases: ${r.grades.length}, passed: ${r.grades.filter((g) => g.ok).length}`,
    `- Result: ${r.ok ? "all thresholds met" : "below threshold"}`,
    "",
    "## Metrics",
    "",
    "| Check | Passed | Rate | Threshold | Met |",
    "| --- | --- | --- | --- | --- |",
    ...r.metrics.map(
      (m) =>
        `| ${m.name} | ${m.passed}/${m.total} | ${m.rate.toFixed(2)} | ${m.threshold.toFixed(2)} | ${m.ok ? "yes" : "no"} |`,
    ),
    "",
    "## Cases",
    "",
    "| Case | Result | Failed checks | Answer |",
    "| --- | --- | --- | --- |",
    ...r.grades.map((g) => {
      const failed = g.checks
        .filter((c) => !c.ok)
        .map((c) => `${c.name}${c.detail ? `: ${c.detail}` : ""}`)
        .join("; ");
      const answer = r.answers[g.id] ?? "";
      const short = answer.length > 300 ? `${answer.slice(0, 297)}...` : answer;
      return `| ${g.id} | ${g.ok ? "pass" : "fail"} | ${cell(failed)} | ${cell(short)} |`;
    }),
    "",
  ];
  return lines.join("\n");
}
