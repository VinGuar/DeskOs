import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { JobLogEntryView, JobView } from "../api/client.ts";
import { JobTranscript, replyMode, transcriptItems } from "./job-chat.tsx";
import { jobLabels } from "./jobs.tsx";

const at = "2026-01-01T00:00:00.000Z";
const noop = () => {};

const job = (extra: Partial<JobView> = {}): JobView => ({
  id: "j1",
  title: "Tidy the notes",
  instructions: "Sort them by month.",
  state: "review",
  source: "user",
  created_at: at,
  updated_at: at,
  budget: {},
  cost_total_usd: 0.25,
  tokens_total: 300,
  ...extra,
});

const log: JobLogEntryView[] = [
  { kind: "started", at, session_id: "s", model: "sonnet" },
  { kind: "text", at, text: "Reading the <notes> folder." },
  { kind: "tool_use", at, tool: "Read", id: "t1", input: { path: "a.md" } },
  { kind: "tool_result", at, id: "t1", is_error: false },
  { kind: "tool_use", at, tool: "Bash", id: "t2", input: { command: "ls" } },
  { kind: "tool_result", at, id: "t2", is_error: true },
  { kind: "denied", at, tool: "Bash", input: { command: "curl x" } },
  { kind: "stderr", at, text: "warning: slow disk" },
  { kind: "text", at, text: "   " },
  { kind: "raw", at, message: { type: "system" } },
  { kind: "finished", at, outcome: "success", cost_usd: 0.25 },
  { kind: "test_started", at, command: ["node", "check.js"] },
  { kind: "test_finished", at, outcome: "failed", exit_code: 1, aborted: false },
  { kind: "feedback", at, text: "Group the old ones too." },
  { kind: "runner_error", at, message: "agent runner failed: boom" },
  { kind: "something_new", at },
];

function expectNoInlineStyles(html: string): void {
  expect(html).not.toMatch(/\sstyle="/);
  expect(html).not.toContain("<script");
}

describe("job transcript", () => {
  it("turns the log into turns, steps, and markers", () => {
    const items = transcriptItems(job(), log, true);
    expect(
      items.map((i) => (i.kind === "step" ? `step:${i.tone}:${i.text}` : `${i.kind}:${i.text}`)),
    ).toEqual([
      "owner:Sort them by month.",
      "marker:Agent started (sonnet)",
      "agent:Reading the <notes> folder.",
      'step:normal:Read {"path":"a.md"}',
      'step:normal:Bash {"command":"ls"}',
      "step:error:Tool failed",
      'step:warn:Not allowed: Bash {"command":"curl x"}',
      "step:muted:warning: slow disk",
      "marker:Agent stopped: success, $0.25",
      "step:normal:Tests started: node check.js",
      "step:error:Tests failed (exit code 1)",
      "owner:Group the old ones too.",
      "step:error:agent runner failed: boom",
    ]);
    expect(items[0]).toMatchObject({ kind: "owner", label: "Instructions" });
    expect(items[11]).toMatchObject({ kind: "owner", label: "You" });
  });

  it("leaves out the instructions when the start of the log is not shown", () => {
    const items = transcriptItems(job(), log.slice(1, 2), false);
    expect(items.map((i) => i.kind)).toEqual(["agent"]);
  });

  it("cuts very long agent messages", () => {
    const long = "x".repeat(25_000);
    const [item] = transcriptItems(job(), [{ kind: "text", at, text: long }], false);
    expect(item?.kind === "agent" ? item.text.length : 0).toBe(20_003);
  });

  it("replies only in review, stops only while the agent may work", () => {
    expect(replyMode("review")).toBe("reply");
    for (const s of ["queued", "starting", "running", "needs_input"])
      expect(replyMode(s)).toBe("stop");
    for (const s of ["approved", "rejected", "failed", "cancelled", "interrupted"]) {
      expect(replyMode(s)).toBe("closed");
    }
  });

  it("renders the transcript as text with a reply box in review", () => {
    const html = renderToString(
      <JobTranscript
        job={job()}
        log={log}
        logTotal={log.length}
        labels={jobLabels(null)}
        busy={false}
        onRequestChanges={noop}
        onStop={noop}
      />,
    );
    expectNoInlineStyles(html);
    expect(html).toContain('aria-label="Transcript"');
    expect(html).toContain("Reading the &lt;notes&gt; folder.");
    expect(html).toContain('data-kind="denied"');
    expect(html).toContain("dk-step-warn");
    expect(html).toContain("Request changes (the agent continues in the same session)");
    expect(html).toContain("Send changes");
    expect(html).not.toContain(">Stop<");
    expect(html).toContain("Cost so far $0.25.");
    expect(html).not.toContain("Earlier entries");
  });

  it("says when earlier entries are left out, and when replies are closed", () => {
    const html = renderToString(
      <JobTranscript
        job={job({ state: "approved" })}
        log={log.slice(-2)}
        logTotal={900}
        labels={jobLabels({ job: { singular: "Errand", plural: "Errands" } })}
        busy={false}
        onRequestChanges={noop}
        onStop={noop}
      />,
    );
    expect(html).toContain("Earlier entries are left out. Showing the last 2 of 900.");
    expect(html).not.toContain("Sort them by month.");
    expect(html).toContain("Replies are closed: this errand is not waiting for review.");
    expect(html).not.toContain("<textarea");
  });
});
