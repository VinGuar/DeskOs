import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { JobLogEntryView, JobView } from "../api/client.ts";
import {
  JobConversation,
  type TranscriptItem,
  transcriptItems,
  WAITING_LABEL,
} from "./job-chat.tsx";
import { replyMode } from "./job-state.ts";

const at = "2026-01-01T00:00:00.000Z";
const noop = () => {};

const job = (extra: Partial<JobView> = {}): JobView => ({
  id: "j1",
  title: "Tidy the notes",
  instructions: "Sort them by **month**.",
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
  { kind: "tool_use", at, tool: "Read", id: "t1", input: { file_path: "/w/sb/a.md" } },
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

/** One short line per item, to compare whole transcripts. */
function brief(item: TranscriptItem): string {
  switch (item.kind) {
    case "owner":
      return `owner:${item.label}:${item.text}`;
    case "agent":
      return `agent:${item.text}`;
    case "steps":
      return `steps:${item.steps.map((s) => `${s.step.verb} ${s.step.target} [${s.status}]`).join(" | ")}`;
    case "tests":
      return `tests:${item.status}:${item.text}:${item.command}`;
    case "run":
      return `run:${item.text}:${item.model}`;
    case "end":
      return `end:${item.text}:${item.failed}`;
    case "notice":
      return `notice:${item.text}`;
    default:
      return "?";
  }
}

describe("job transcript", () => {
  it("turns the log into turns, folded steps, tests, and run markers", () => {
    expect(transcriptItems(job(), log, true, "/w/sb").map(brief)).toEqual([
      "owner:Instructions:Sort them by **month**.",
      "run:Agent started:sonnet",
      "agent:Reading the <notes> folder.",
      "steps:Read a.md [done] | Ran ls [failed] | Ran curl x [blocked] | Warning warning: slow disk [done]",
      "end:Finished · $0.25:false",
      "tests:failed:Tests failed (exit code 1):node check.js",
      "owner:You:Group the old ones too.",
      "notice:agent runner failed: boom",
    ]);
  });

  it("marks a denied call as blocked, matched by tool and input", () => {
    const items = transcriptItems(
      job(),
      [
        { kind: "started", at, session_id: "s", model: null },
        { kind: "tool_use", at, tool: "Bash", id: "t3", input: { command: "npm test" } },
        { kind: "tool_result", at, id: "t3", is_error: true },
        { kind: "text", at, text: "I could not run it." },
        { kind: "denied", at, tool: "Bash", input: { command: "npm test" } },
        { kind: "finished", at, outcome: "error", cost_usd: null },
      ],
      false,
    );
    expect(items.map(brief)).toEqual([
      "run:Agent continued:",
      "steps:Ran npm test [blocked]",
      "agent:I could not run it.",
      "end:Ended with an error:true",
    ]);
  });

  it("shows a message as waiting until the agent's next run takes it", () => {
    const waiting = transcriptItems(
      job(),
      [{ kind: "feedback", at, text: "And the beans", queued: true }],
      false,
    );
    expect(waiting[0]).toMatchObject({ kind: "owner", label: WAITING_LABEL, waiting: true });
    const taken = transcriptItems(
      job(),
      [
        { kind: "started", at, session_id: "s", model: null },
        { kind: "finished", at, outcome: "success" },
        { kind: "feedback", at, text: "And the beans", queued: true },
        { kind: "started", at, session_id: "s", model: null },
      ],
      true,
    );
    expect(taken.map(brief)).toEqual([
      "owner:Instructions:Sort them by **month**.",
      "run:Agent started:",
      "end:Finished:false",
      "owner:You:And the beans",
      "run:Agent continued:",
    ]);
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

  it("replies in review, takes messages while the agent works, closes after", () => {
    expect(replyMode("review")).toBe("reply");
    for (const s of ["queued", "starting", "running", "needs_input"])
      expect(replyMode(s)).toBe("working");
    for (const s of ["approved", "rejected", "failed", "cancelled", "interrupted"]) {
      expect(replyMode(s)).toBe("closed");
    }
  });
});

describe("job conversation rendering", () => {
  const render = (j: JobView, entries: JobLogEntryView[], total = entries.length, word = "Job") =>
    renderToString(
      <JobConversation
        job={j}
        log={entries}
        logTotal={total}
        jobWord={word}
        busy={false}
        onMessage={noop}
      />,
    );

  it("renders turns as text and Markdown, steps folded, and a reply box in review", () => {
    const html = render(job({ sandbox: { provider: "x", path: "/w/sb", created_at: at } }), log);
    expect(html).not.toMatch(/\sstyle="/);
    expect(html).not.toContain("<script");
    expect(html).toContain('aria-label="Transcript"');
    expect(html).toContain("Sort them by <strong>month</strong>.");
    expect(html).toContain("Reading the &lt;notes&gt; folder.");
    expect(html).toContain("Read 1 file, ran 2 commands, 1 warning");
    expect(html).toContain(">1 blocked<");
    expect(html).toContain(">1 failed<");
    expect(html).toContain('data-status="blocked"');
    expect(html).toContain('data-role="run"');
    expect(html).toContain("Tests failed (exit code 1)");
    expect(html).toContain('placeholder="Ask for changes"');
    expect(html).toContain("The agent continues in the same session.");
    expect(html).toContain('aria-label="Send"');
    expect(html).not.toContain(">Stop<");
    expect(html).not.toContain("Earlier entries");
  });

  it("says when earlier entries are left out, and when replies are closed", () => {
    const html = render(job({ state: "approved" }), log.slice(-2), 900, "Errand");
    expect(html).toContain("Earlier entries are left out. Showing the last 2 of 900.");
    expect(html).not.toContain("Sort them by");
    expect(html).toContain("The agent is done. This errand is approved.");
    expect(html).not.toContain("<textarea");
  });

  it("folds long instructions behind Show all", () => {
    const html = render(job({ instructions: "Step.\n".repeat(30) }), []);
    expect(html).toContain('data-clamped="true"');
    expect(html).toContain(">Show all<");
    expect(render(job(), [])).not.toContain("Show all");
  });

  it("shows the agent at work, and that a message waits for it", () => {
    const html = render(job({ state: "running" }), [
      { kind: "started", at, session_id: "s", model: null },
      { kind: "tool_use", at, tool: "Read", id: "t1", input: { file_path: "a.md" } },
    ]);
    expect(html).toContain("The agent is working · $0.25 so far");
    expect(html).toContain("The agent reads this when its current run ends.");
    expect(html).toContain("dk-spinner");
  });
});
