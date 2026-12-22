import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DaemonClient, type JobView } from "../api/client.ts";
import { createDefaultPanelRegistry } from "../index.ts";
import { App } from "./App.tsx";
import {
  describeLogEntry,
  diffLines,
  isActive,
  JobReview,
  jobActions,
  jobLabels,
  newJobFromForm,
  QueueView,
  stateLabel,
} from "./jobs.tsx";

const at = "2026-01-01T00:00:00.000Z";

const job = (extra: Partial<JobView> = {}): JobView => ({
  id: "j1",
  title: "Tidy the notes",
  instructions: "Sort them",
  state: "review",
  source: "user",
  created_at: at,
  updated_at: at,
  provider: "core.scratch",
  budget: {},
  cost_total_usd: 0.25,
  tokens_total: 300,
  sandbox: { provider: "scratch", path: "/w/.deskos/sandboxes/j1", created_at: at },
  last_run: {
    outcome: "success",
    finished_at: at,
    cost_usd: 0.25,
    turns: 2,
    result: "Sorted.",
    errors: [],
  },
  changes: { files: 1, additions: 2, deletions: 0 },
  ...extra,
});

const labels = jobLabels(null);
const noop = () => {};

function expectNoInlineStyles(html: string): void {
  expect(html).not.toMatch(/\sstyle="/);
  expect(html).not.toContain("<script");
}

describe("job view helpers", () => {
  it("classifies unified diff lines", () => {
    expect(
      diffLines(
        "--- /dev/null\n+++ b/a.md\n@@ -0,0 +1,2 @@\n+one\n-two\n same\n\\ No newline at end of file\n",
      ),
    ).toEqual([
      { kind: "file", text: "--- /dev/null" },
      { kind: "file", text: "+++ b/a.md" },
      { kind: "hunk", text: "@@ -0,0 +1,2 @@" },
      { kind: "add", text: "+one" },
      { kind: "del", text: "-two" },
      { kind: "context", text: " same" },
      { kind: "note", text: "\\ No newline at end of file" },
    ]);
    expect(diffLines("")).toEqual([]);
  });

  it("describes every log entry kind in one line", () => {
    const cases: [Record<string, unknown>, string | RegExp][] = [
      [{ kind: "started", model: "sonnet" }, "Agent started (sonnet)"],
      [{ kind: "started", model: null }, "Agent started"],
      [{ kind: "text", text: "Hello" }, "Hello"],
      [{ kind: "tool_use", tool: "Edit", input: { file: "a" } }, 'Edit {"file":"a"}'],
      [{ kind: "tool_result", is_error: true }, "Tool failed"],
      [{ kind: "tool_result", is_error: false }, "Tool finished"],
      [{ kind: "denied", tool: "Bash", input: { command: "rm" } }, /^Not allowed: Bash/],
      [{ kind: "stderr", text: "warn" }, "warn"],
      [{ kind: "malformed", line: "{x" }, "Unreadable output: {x"],
      [{ kind: "runner_error", message: "broke" }, "broke"],
      [{ kind: "raw", message: { type: "system" } }, "Other output (system)"],
      [{ kind: "raw" }, "Other output (unknown)"],
      [{ kind: "finished", outcome: "success", cost_usd: 0.5 }, "Agent stopped: success, $0.50"],
      [{ kind: "finished", outcome: "crashed", cost_usd: null }, "Agent stopped: crashed"],
      [{ kind: "future_kind" }, "future_kind"],
    ];
    for (const [entry, want] of cases) {
      const got = describeLogEntry({ at, ...entry } as never);
      if (typeof want === "string") expect(got).toBe(want);
      else expect(got).toMatch(want);
    }
    expect(describeLogEntry({ kind: "text", at, text: "x".repeat(1000) } as never)).toHaveLength(
      301,
    );
  });

  it("offers the actions each state allows", () => {
    expect(jobActions("review")).toEqual(["request-changes", "reject"]);
    expect(jobActions("interrupted")).toEqual(["resume", "discard"]);
    for (const s of ["queued", "starting", "running", "needs_input"]) {
      expect(jobActions(s)).toEqual(["cancel"]);
    }
    for (const s of ["approved", "rejected", "failed", "cancelled"])
      expect(jobActions(s)).toEqual([]);
    expect(isActive("running")).toBe(true);
    expect(isActive("review")).toBe(false);
    expect(stateLabel("needs_input")).toBe("Waiting for you");
    expect(stateLabel("odd")).toBe("odd");
  });

  it("builds a create request from the form and says what is missing", () => {
    const base = {
      title: " Tidy ",
      instructions: " Sort ",
      provider: "core.scratch",
      target: "",
      cost: "",
      minutes: "",
      files: "",
    };
    expect(newJobFromForm(base)).toEqual({
      ok: true,
      input: { title: "Tidy", instructions: "Sort", provider: "core.scratch" },
    });
    expect(
      newJobFromForm({ ...base, target: " /w/app ", cost: "2.5", minutes: "1.5", files: "10" }),
    ).toEqual({
      ok: true,
      input: {
        title: "Tidy",
        instructions: "Sort",
        provider: "core.scratch",
        target: "/w/app",
        budget: { max_cost_usd: 2.5, max_wall_ms: 90_000, max_files_changed: 10 },
      },
    });
    expect(newJobFromForm({ ...base, title: " " })).toMatchObject({ ok: false, error: /title/ });
    expect(newJobFromForm({ ...base, instructions: "" })).toMatchObject({ ok: false });
    expect(newJobFromForm({ ...base, provider: "" })).toMatchObject({ ok: false });
    for (const bad of [{ cost: "-1" }, { minutes: "abc" }, { files: "0" }]) {
      expect(newJobFromForm({ ...base, ...bad })).toMatchObject({ ok: false, error: /positive/ });
    }
    expect(newJobFromForm({ ...base, files: "1.5" })).toMatchObject({ ok: false, error: /whole/ });
  });

  it("uses the pack's words when it has them", () => {
    expect(labels.job.singular).toBe("Job");
    const swe = jobLabels({
      job: { singular: "Agent run", plural: "Agent runs" },
      sandbox: { singular: "Workbench", plural: "Workbenches" },
    });
    expect(swe.job.plural).toBe("Agent runs");
    expect(swe.sandbox.singular).toBe("Workbench");
  });
});

describe("queue and review rendering", () => {
  it("lists jobs with state and cost, and an empty state in the pack's words", () => {
    const html = renderToString(
      <QueueView
        jobs={[job(), job({ id: "j2", title: "Second", state: "running", changes: undefined })]}
        providers={[{ id: "core.scratch", label: "Scratch folder" }]}
        labels={labels}
        creating={false}
        newJobOpen={true}
        onNewJobToggle={noop}
        onCreate={noop}
        onOpen={noop}
      />,
    );
    expect(html).toContain("Tidy the notes");
    expect(html).toContain("Ready for review");
    expect(html).toContain("$0.25");
    expect(html).toContain('data-state="running"');
    expect(html).toContain("Scratch folder");
    expect(html).toContain("<details");
    expectNoInlineStyles(html);
    const empty = renderToString(
      <QueueView
        jobs={[]}
        providers={[]}
        labels={jobLabels({ job: { singular: "Agent run", plural: "Agent runs" } })}
        creating={false}
        newJobOpen={false}
        onNewJobToggle={noop}
        onCreate={noop}
        onOpen={noop}
      />,
    );
    expect(empty).toContain("No agent runs yet.");
    expect(empty).toContain("New agent run");
  });

  it("shows a review with summary, changes, log, and the review actions", () => {
    const html = renderToString(
      <JobReview
        job={job({
          sandbox: { provider: "x", path: "/p", created_at: at, meta: { base: "abc123" } },
        })}
        log={[
          { kind: "started", at, session_id: "s", model: null },
          { kind: "text", at, text: "<img src=x onerror=alert(1)>" },
        ]}
        logTotal={5}
        diff={{
          status: "ready",
          diff: {
            files: [
              { path: "a.md", status: "added", additions: 2, deletions: 0 },
              { path: "b.md", status: "renamed", from: "old.md", additions: 0, deletions: 0 },
              { path: "c.bin", status: "modified", additions: null, deletions: null },
            ],
            patch: "+++ b/a.md\n+one\n",
            truncated: true,
          },
        }}
        labels={labels}
        busy={false}
        onBack={noop}
        onAction={noop}
        onRequestChanges={noop}
        onOpenApprovals={noop}
      />,
    );
    expect(html).toContain("Sorted.");
    expect(html).toContain("old.md → b.md");
    expect(html).toContain("binary");
    expect(html).toContain('class="dk-diff-line dk-diff-add"');
    expect(html).toContain("too large to show in full");
    expect(html).toContain("Showing the last 2 of 5.");
    expect(html).toContain("Send changes");
    expect(html).toContain("Reject and delete the work");
    expect(html).toContain("abc123");
    // Agent output is data: escaped, never markup.
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img");
    expectNoInlineStyles(html);
  });

  it("shows a running job with cancel and no changes yet", () => {
    const html = renderToString(
      <JobReview
        job={job({ state: "running", last_run: undefined, changes: undefined })}
        log={[]}
        logTotal={0}
        diff={{ status: "running" }}
        labels={labels}
        busy={false}
        onBack={noop}
        onAction={noop}
        onRequestChanges={noop}
        onOpenApprovals={noop}
      />,
    );
    expect(html).toContain("Changes show here once the agent stops.");
    expect(html).toContain(">Cancel<");
    expect(html).toContain("Nothing logged yet.");
    expect(html).not.toContain("Send changes");
  });

  it("explains a job paused at a limit and links to its approval", () => {
    const html = renderToString(
      <JobReview
        job={job({
          state: "needs_input",
          budget: { max_cost_usd: 2 },
          cost_total_usd: 2,
          limit_hit: { limit: "max_cost_usd", used: 2, allowed: 2 },
          pending_approval: "p1",
          error: "something odd",
        })}
        log={[]}
        logTotal={0}
        diff={{ status: "error" }}
        labels={labels}
        busy={true}
        onBack={noop}
        onAction={noop}
        onRequestChanges={noop}
        onOpenApprovals={noop}
      />,
    );
    expect(html).toContain("Paused at its cost limit: used $2.00, limit $2.00.");
    expect(html).toContain("Decide in Approvals");
    expect(html).toContain("$2.00 of $2.00");
    expect(html).toContain("something odd");
    expect(html).toContain("could not be read");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Cancel/);
  });

  it("shows other limits and states in plain words", () => {
    const time = renderToString(
      <JobReview
        job={job({
          state: "needs_input",
          limit_hit: { limit: "max_wall_ms", used: 61_000, allowed: null },
          last_run: {
            outcome: "timed_out",
            finished_at: at,
            cost_usd: null,
            turns: null,
            result: null,
            errors: ["timed out"],
          },
          sandbox: undefined,
          model: "opus",
        })}
        log={[]}
        logTotal={0}
        diff={{ status: "none" }}
        labels={labels}
        busy={false}
        onBack={noop}
        onAction={noop}
        onRequestChanges={noop}
        onOpenApprovals={noop}
      />,
    );
    expect(time).toContain("Paused at its time limit: used 61 s, limit unknown.");
    expect(time).toContain("no summary");
    expect(time).toContain("timed out");
    expect(time).toContain("There is no sandbox to show.");
    expect(time).toContain("opus");
    const loading = renderToString(
      <JobReview
        job={job({
          state: "interrupted",
          limit_hit: { limit: "max_files_changed", used: 3, allowed: 2 },
        })}
        log={[]}
        logTotal={0}
        diff={{ status: "loading" }}
        labels={labels}
        busy={false}
        onBack={noop}
        onAction={noop}
        onRequestChanges={noop}
        onOpenApprovals={noop}
      />,
    );
    expect(loading).toContain("Loading");
    expect(loading).toContain("file change limit: used 3, limit 2");
    expect(loading).toContain(">Resume<");
    expect(loading).toContain(">Discard<");
  });

  it("the app shows the queue and an open review from its initial state", () => {
    const client = new DaemonClient({
      baseUrl: "",
      token: "t",
      fetch: (async () => new Response("{}", { status: 500 })) as typeof fetch,
    });
    const common = {
      client,
      stream: null,
      registry: createDefaultPanelRegistry(),
    };
    const queue = renderToString(
      <App
        {...common}
        initial={{
          workspaces: [{ id: "a", name: "A", type: "personal" }],
          current: "a",
          view: "queue",
          jobs: [job()],
          vocabulary: { job: { singular: "Agent run", plural: "Agent runs" } },
        }}
      />,
    );
    expect(queue).toContain("Queue");
    expect(queue).toContain("Tidy the notes");
    expect(queue).toContain("New agent run");
    const review = renderToString(
      <App
        {...common}
        initial={{
          workspaces: [{ id: "a", name: "A", type: "personal" }],
          current: "a",
          view: "queue",
          review: { job: job(), log: [], logTotal: 0, diff: { status: "loading" } },
        }}
      />,
    );
    expect(review).toContain("Back to queue");
    expectNoInlineStyles(review);
  });
});
