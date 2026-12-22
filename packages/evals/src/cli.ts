/**
 * `pnpm eval`: runs the Ask grounding cases against the real model through
 * the Claude Code CLI (the owner's own login; costs a little per case) and
 * writes `docs/evals/<date>-ask-grounding.md` (SPEC 10.6). Not run in CI.
 *
 *   pnpm eval [--model haiku] [--cases note-fact,general] [--timeout-ms 120000] [--no-write]
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { CHAT_SYSTEM_PROMPT, ClaudeCodeChatModel, DEFAULT_CHAT_MODEL } from "@deskos/core";
import { GROUNDING_CASES } from "./ask-grounding.fixtures.ts";
import { gradeCase, summarize } from "./grade.ts";
import { formatReport } from "./report.ts";
import { runGrounding } from "./run-ask.ts";

const { values } = parseArgs({
  options: {
    model: { type: "string", default: DEFAULT_CHAT_MODEL },
    cases: { type: "string" },
    "timeout-ms": { type: "string", default: "120000" },
    "no-write": { type: "boolean", default: false },
  },
});

const wanted = values.cases ? new Set(values.cases.split(",").map((s) => s.trim())) : null;
const cases = GROUNDING_CASES.filter((c) => wanted === null || wanted.has(c.id));
if (cases.length === 0) {
  console.error("No cases match --cases.");
  process.exit(2);
}
const timeoutMs = Number(values["timeout-ms"]);
if (!Number.isInteger(timeoutMs) || timeoutMs < 1000) {
  console.error("--timeout-ms must be a whole number of at least 1000.");
  process.exit(2);
}

const root = mkdtempSync(path.join(os.tmpdir(), "deskos-eval-"));
const model = new ClaudeCodeChatModel();
try {
  console.log(`Ask grounding: ${cases.length} cases on ${model.label} (${values.model}).`);
  const runs = await runGrounding({
    cases,
    model,
    root,
    modelName: values.model,
    timeoutMs,
    onCase: (r) => console.log(`  ${r.id}: ${r.status}`),
  });
  const grades = runs.map((r) => {
    const c = cases.find((x) => x.id === r.id);
    if (!c) throw new Error(`unknown case ${r.id}`);
    return gradeCase(c, r);
  });
  const summary = summarize(grades);
  for (const m of summary.metrics) {
    console.log(
      `${m.ok ? "ok  " : "FAIL"} ${m.name}: ${m.passed}/${m.total} (needs ${m.threshold})`,
    );
  }
  const date = new Date().toISOString().slice(0, 10);
  const report = formatReport({
    date,
    model: model.label,
    modelName: values.model,
    promptVersion: createHash("sha256").update(CHAT_SYSTEM_PROMPT).digest("hex").slice(0, 12),
    grades,
    metrics: summary.metrics,
    ok: summary.ok,
    answers: Object.fromEntries(runs.map((r) => [r.id, r.answer])),
  });
  if (!values["no-write"]) {
    const dir = path.resolve(import.meta.dirname, "..", "..", "..", "docs", "evals");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${date}-ask-grounding.md`);
    writeFileSync(file, report);
    console.log(`Wrote ${file}`);
  }
  process.exitCode = summary.ok ? 0 : 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
