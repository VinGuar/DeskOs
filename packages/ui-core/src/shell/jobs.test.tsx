import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DaemonClient, type JobView } from "../api/client.ts";
import { createDefaultPanelRegistry } from "../index.ts";
import { App } from "./App.tsx";
import {
  describeLogEntry,
  diffLines,
  formatCommand,
  isActive,
  JobReview,
  jobActions,
  jobLabels,
  newJobFromForm,
  parseCommandLine,
  QueueView,
  stateLabel,
  testOutcomeText,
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

  it("fills the new job form from a prefill, which creates nothing by itself", () => {
    const html = renderToString(
      <QueueView
        jobs={[]}
        providers={[{ id: "core.scratch", label: "Scratch folder" }]}
        labels={labels}
        creating={false}
        newJobOpen={true}
        onNewJobToggle={noop}
        onCreate={() => {
          throw new Error("must not create");
        }}
        onOpen={noop}
        prefill={{ title: "Sort the <notes>", instructions: "Group them by month.", seq: 1 }}
      />,
    );
    expect(html).toMatch(/id="job-title"[^>]*value="Sort the &lt;notes&gt;"/);
    expect(html).toContain(">Group them by month.</textarea>");
    expect(html).toContain('dk-new-job" open=""');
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

  it("shows a running job with Stop in the transcript and no changes yet", () => {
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
    expect(html).toContain(">Stop<");
    expect(html).toContain("Cancels the job and deletes its work so far.");
    expect(html).toContain("The agent is working. Cost so far $0.25.");
    expect(html).not.toContain(">Cancel<");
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
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Stop/);
    expect(html).toContain("Paused at a limit: decide in Approvals.");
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

describe("post-run tests in the UI (M2-T05)", () => {
  const review = (j: JobView, log: Parameters<typeof JobReview>[0]["log"]) =>
    renderToString(
      <JobReview
        job={j}
        log={log}
        logTotal={log.length}
        diff={{ status: "none" }}
        labels={labels}
        busy={false}
        onBack={noop}
        onAction={noop}
        onRequestChanges={noop}
        onOpenApprovals={noop}
      />,
    );
  const run = (outcome: string, exit_code: number | null, extra = {}) => ({
    command: ["pnpm", "test", "--filter", "my lib"],
    outcome,
    exit_code,
    duration_ms: 2500,
    finished_at: at,
    ...extra,
  });

  it("splits a typed command into program and arguments, with no shell meaning", () => {
    expect(parseCommandLine("pnpm test")).toEqual(["pnpm", "test"]);
    expect(parseCommandLine('  node  "my script.js"  --x="a b" ')).toEqual([
      "node",
      "my script.js",
      "--x=a b",
    ]);
    expect(parseCommandLine('run ""')).toEqual(["run", ""]);
    expect(parseCommandLine("a && b; $(c) | d")).toEqual(["a", "&&", "b;", "$(c)", "|", "d"]);
    expect(parseCommandLine('open "quote')).toBeNull();
    expect(parseCommandLine("")).toEqual([]);
    expect(formatCommand(["pnpm", "test", "my lib", ""])).toBe('pnpm test "my lib" ""');
  });

  it("the form sends a parsed command, an empty one for no tests, or none for the default", () => {
    const base = {
      title: "T",
      instructions: "I",
      provider: "core.scratch",
      target: "",
      cost: "",
      minutes: "",
      files: "",
    };
    expect(newJobFromForm({ ...base, tests: "pnpm test" })).toMatchObject({
      ok: true,
      input: { test_command: ["pnpm", "test"] },
    });
    expect(newJobFromForm({ ...base, tests: "pnpm test", noTests: true })).toMatchObject({
      ok: true,
      input: { test_command: [] },
    });
    const plain = newJobFromForm({ ...base, tests: "  " });
    expect(plain.ok && "test_command" in plain.input).toBe(false);
    expect(newJobFromForm({ ...base, tests: '"unclosed' })).toEqual({
      ok: false,
      error: "The test command has an unclosed quote.",
    });
    expect(newJobFromForm({ ...base, tests: '"" x' })).toEqual({
      ok: false,
      error: "The test command needs a program name.",
    });
  });

  it("describes test results in plain words", () => {
    expect(testOutcomeText("passed", 0)).toBe("Tests passed");
    expect(testOutcomeText("failed", 2)).toBe("Tests failed (exit code 2)");
    expect(testOutcomeText("failed", null)).toBe("Tests failed");
    expect(testOutcomeText("timed_out", null)).toBe("Tests ran out of time and were stopped");
    expect(testOutcomeText("error", null, "program not found: x")).toBe(
      "Tests could not start: program not found: x",
    );
    expect(describeLogEntry({ kind: "test_started", at, command: ["pnpm", "test"] })).toBe(
      "Tests started: pnpm test",
    );
    expect(describeLogEntry({ kind: "test_finished", at, outcome: "failed", exit_code: 1 })).toBe(
      "Tests failed (exit code 1)",
    );
    expect(describeLogEntry({ kind: "test_finished", at, aborted: true, outcome: "failed" })).toBe(
      "Tests stopped",
    );
  });

  it("the review shows the result, the command, and the output as text", () => {
    const html = review(job({ test_run: run("failed", 1) }), [
      { kind: "started", at },
      { kind: "finished", at, outcome: "success" },
      { kind: "test_started", at, command: ["pnpm", "test"] },
      {
        kind: "test_finished",
        at,
        outcome: "failed",
        exit_code: 1,
        stdout: "1 failed <b>x</b>",
        stderr: "AssertionError",
        truncated: true,
      },
    ]);
    expect(html).toContain("Tests failed (exit code 1)");
    expect(html).toContain("in 2.5 s");
    expect(html).toContain("pnpm test --filter &quot;my lib&quot;");
    expect(html).toContain("1 failed &lt;b&gt;x&lt;/b&gt;");
    expect(html).toContain("AssertionError");
    expect(html).toContain("only its end is kept");
    expect(html).not.toContain("<b>");
    expectNoInlineStyles(html);
  });

  it("says when tests are running, and when none ran", () => {
    const running = review(job({ state: "running", last_run: undefined }), [
      { kind: "started", at },
      { kind: "test_started", at, command: ["pnpm", "test"] },
    ]);
    expect(running).toContain("Tests are running.");
    const rerun = review(job({ state: "running", test_run: run("passed", 0) }), [
      { kind: "started", at },
    ]);
    expect(rerun).not.toContain("Tests passed");
    expect(review(job(), [])).toContain("No tests ran for this run.");
    // Output from an earlier run is not shown as this run's.
    const stale = review(job({ test_run: run("passed", 0) }), [
      { kind: "test_finished", at, outcome: "failed", stdout: "OLD OUTPUT" },
      { kind: "started", at },
    ]);
    expect(stale).toContain("Tests passed");
    expect(stale).not.toContain("OLD OUTPUT");
  });

  it("the new job form shows the workspace default", () => {
    const html = renderToString(
      <QueueView
        jobs={[]}
        providers={[{ id: "core.scratch", label: "Scratch folder" }]}
        defaultTestCommand={["pnpm", "test"]}
        labels={labels}
        creating={false}
        newJobOpen={true}
        onNewJobToggle={noop}
        onCreate={noop}
        onOpen={noop}
      />,
    );
    expect(html).toContain("Leave empty to use this workspace&#x27;s: pnpm test");
    expect(html).toContain("Run no tests");
  });
});

describe("approve in the review (M2-T06)", () => {
  const review = (j: JobView, modes: { id: string; label: string }[] = []) =>
    renderToString(
      <JobReview
        job={j}
        modes={modes}
        log={[]}
        logTotal={0}
        diff={{ status: "none" }}
        labels={labels}
        busy={false}
        onBack={noop}
        onAction={noop}
        onRequestChanges={noop}
        onOpenApprovals={noop}
        onApprove={noop}
      />,
    );

  it("says what approving will do, and that it asks first", () => {
    const one = review(job(), [{ id: "publish", label: "Publish to the shelf" }]);
    expect(one).toContain(">Approve<");
    expect(one).toContain(
      "Approving asks you to confirm in Approvals, then: Publish to the shelf.",
    );
    expect(one).not.toContain("<select");
    const two = review(job(), [
      { id: "publish", label: "Publish to the shelf" },
      { id: "copy", label: "Copy out" },
    ]);
    expect(two).toContain('id="job-delivery"');
    expect(two).toContain("Copy out");
    expect(review(job())).toContain("then marks it approved. The work stays where it is.");
    expect(review(job({ state: "running" }))).not.toContain(">Approve<");
  });

  it("shows a waiting request and the result", () => {
    const waiting = review(
      job({
        delivery: {
          pending_approval: "p1",
          mode: "publish",
          summary: "Publish draft 3 to the shelf",
        },
      }),
    );
    expect(waiting).toContain(
      "Waiting for your decision in Approvals: Publish draft 3 to the shelf",
    );
    expect(waiting).toContain("Decide in Approvals");
    expect(waiting).not.toContain(">Approve<");
    const done = review(
      job({
        state: "approved",
        delivered: { mode: "publish", summary: "Published to the shelf as v3", at },
      }),
    );
    expect(done).toContain("Approved. Published to the shelf as v3");
  });
});
