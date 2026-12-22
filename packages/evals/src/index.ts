// Evals for AI output (SPEC 10.6). CI replays recorded answers; `pnpm eval` calls the real model.
export {
  GROUNDING_CASES,
  type GroundingCase,
  type GroundingExpect,
  type GroundingJob,
} from "./ask-grounding.fixtures.ts";
export {
  type CaseGrade,
  type CaseRun,
  type Check,
  type CheckName,
  citedRefs,
  foreignLines,
  gradeCase,
  type Metric,
  saysNothingFound,
  summarize,
  THRESHOLDS,
} from "./grade.ts";
export { formatReport, type ReportInput } from "./report.ts";
export { RecordingChatModel, replayModel, runGrounding } from "./run-ask.ts";
