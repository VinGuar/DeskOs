import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DaemonClient, type JobLogEntryView, type JobView } from "../api/client.ts";
import { createDefaultPanelRegistry } from "../index.ts";
import { App } from "./App.tsx";
import {
  formatCommand,
  isActive,
  jobActions,
  limitText,
  needsOwner,
  outcomeText,
  parseCommandLine,
  stateLabel,
  stateTone,
  testOutcomeText,
} from "./job-state.ts";
import {
  type DiffState,
  describeLogEntry,
  diffLines,
  groupJobs,
  JobPage,
  type JobPageProps,
  JobsView,
  type JobTab,
  jobLabels,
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

function page(
  j: JobView,
  opts: {
    tab?: JobTab;
    log?: JobLogEntryView[];
    logTotal?: number;
    diff?: DiffState;
    busy?: boolean;
    modes?: JobPageProps["modes"];
  } = {},
): string {
  const log = opts.log ?? [];
  return renderToString(
    <JobPage
      job={j}
      log={log}
      logTotal={opts.logTotal ?? log.length}
      diff={opts.diff ?? { status: "none" }}
      labels={labels}
      busy={opts.busy ?? false}
      onBack={noop}
      onAction={noop}
      onMessage={noop}
      onOpenApprovals={noop}
      onApprove={noop}
      {...(opts.modes ? { modes: opts.modes } : {})}
      {...(opts.tab ? { tab: opts.tab } : {})}
    />,
  );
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

  it("describes every log entry kind in one plain line", () => {
    const cases: [Record<string, unknown>, string | RegExp][] = [
      [{ kind: "started", model: "sonnet" }, "Agent started (sonnet)"],
      [{ kind: "started", model: null }, "Agent started"],
      [{ kind: "text", text: "Hello" }, "Hello"],
      [{ kind: "tool_use", tool: "Edit", input: { file_path: "/w/s/a.md" } }, "Edited s/a.md"],
      [{ kind: "tool_use", tool: "Bash", input: { command: "npm test" } }, "Ran npm test"],
      [{ kind: "tool_result", is_error: true }, "Tool failed"],
      [{ kind: "tool_result", is_error: false }, "Tool finished"],
      [{ kind: "denied", tool: "Bash", input: { command: "rm x" } }, "Blocked: Ran rm x"],
      [{ kind: "feedback", text: "More please" }, "You: More please"],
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
      const got = describeLogEntry({ at, ...entry } as never, "/w");
      if (typeof want === "string") expect(got).toBe(want);
      else expect(got).toMatch(want);
    }
    expect(describeLogEntry({ kind: "text", at, text: "x".repeat(1000) } as never)).toHaveLength(
      301,
    );
  });

  it("offers the actions each state allows, and colors each state", () => {
    expect(jobActions("review")).toEqual(["request-changes", "reject"]);
    expect(jobActions("interrupted")).toEqual(["resume", "discard"]);
    for (const s of ["queued", "starting", "running", "needs_input"]) {
      expect(jobActions(s)).toEqual(["cancel"]);
    }
    for (const s of ["approved", "rejected", "failed", "cancelled"])
      expect(jobActions(s)).toEqual([]);
    expect(isActive("running")).toBe(true);
    expect(isActive("review")).toBe(false);
    expect(needsOwner("interrupted")).toBe(true);
    expect(needsOwner("running")).toBe(false);
    expect(stateLabel("needs_input")).toBe("Waiting for you");
    expect(stateLabel("odd")).toBe("odd");
    expect(stateTone("running")).toBe("active");
    expect(stateTone("review")).toBe("attention");
    expect(stateTone("approved")).toBe("ok");
    expect(stateTone("failed")).toBe("danger");
    expect(stateTone("cancelled")).toBe("neutral");
    expect(outcomeText("max_budget")).toBe("Stopped at the cost limit");
    expect(outcomeText("")).toBe("Ended");
    expect(limitText({ limit: "max_tokens", used: 10, allowed: 5 })).toBe(
      "Paused at its token limit: used 10, limit 5.",
    );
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

  it("groups jobs: waiting on the owner, in progress, finished", () => {
    const groups = groupJobs([
      job({ id: "a", state: "approved" }),
      job({ id: "b", state: "running" }),
      job({ id: "c", state: "review" }),
      job({ id: "d", state: "queued" }),
    ]);
    expect(groups.map((g) => [g.label, g.jobs.map((j) => j.id)])).toEqual([
      ["Needs you", ["c"]],
      ["In progress", ["b", "d"]],
      ["Finished", ["a"]],
    ]);
    expect(groupJobs([])).toEqual([]);
  });
});

describe("jobs list and job page rendering", () => {
  it("lists jobs in groups with status, changes, and cost, and says jobs come from Home", () => {
    const html = renderToString(
      <JobsView
        jobs={[job(), job({ id: "j2", title: "Second", state: "running", changes: undefined })]}
        labels={labels}
        onOpen={noop}
        onHome={noop}
      />,
    );
    expect(html).toContain("Tidy the notes");
    expect(html).toContain("Ready for review");
    expect(html).toContain("Needs you");
    expect(html).toContain("In progress");
    expect(html).toContain("$0.25");
    expect(html).toContain("1 file");
    expect(html).toContain('data-state="running"');
    // No form: jobs are made on Home.
    expect(html).not.toContain("<form");
    expectNoInlineStyles(html);
    const empty = renderToString(
      <JobsView
        jobs={[]}
        labels={jobLabels({ job: { singular: "Agent run", plural: "Agent runs" } })}
        onOpen={noop}
        onHome={noop}
      />,
    );
    expect(empty).toContain("No agent runs yet");
    expect(empty).toContain("turn on Agent and describe the task");
    expect(empty).toContain("drafts an agent run for you to start");
    expect(empty).toContain(">Go to Home<");
  });

  it("opens on the conversation with the status, the decision, and the tabs", () => {
    const html = page(
      job({ sandbox: { provider: "x", path: "/p", created_at: at, meta: { base: "abc123" } } }),
      {
        log: [
          { kind: "started", at, session_id: "s", model: null },
          { kind: "text", at, text: "<img src=x onerror=alert(1)>" },
        ],
        logTotal: 5,
      },
    );
    expect(html).toContain('<h1 id="job-title" class="dk-job-title">Tidy the notes</h1>');
    expect(html).toContain("All jobs");
    expect(html).toContain('data-testid="job-state"');
    expect(html).toContain("Ready for review");
    expect(html).toContain(">Request changes<");
    expect(html).toContain(">Reject<");
    expect(html).toMatch(/>Approve</);
    expect(html).toContain('role="tablist"');
    expect(html).toMatch(/aria-selected="true"[^>]*>Conversation</);
    expect(html).toContain('aria-label="Transcript"');
    expect(html).toContain("Earlier entries are left out. Showing the last 2 of 5.");
    expect(html).toContain('aria-label="Send"');
    // Agent output is data: escaped, never markup.
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img");
    expectNoInlineStyles(html);
  });

  it("shows the changes on their own tab", () => {
    const html = page(job(), {
      tab: "changes",
      diff: {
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
      },
    });
    expect(html).toContain("3 files changed");
    expect(html).toContain('aria-label="Files changed"');
    expect(html).toContain("old.md → b.md");
    expect(html).toContain("binary");
    expect(html).toContain('class="dk-diff-line dk-diff-add"');
    expect(html).toContain("too large to show in full");
    expect(html).toMatch(/aria-selected="true"[^>]*>Changes/);
    expect(html).not.toContain('aria-label="Transcript"');
    expectNoInlineStyles(html);
  });

  it("shows the summary, facts, instructions, and event log on Details", () => {
    const html = page(
      job({
        sandbox: { provider: "x", path: "/p", created_at: at, meta: { base: "abc123" } },
        last_run: {
          outcome: "success",
          finished_at: at,
          cost_usd: 0.25,
          turns: 2,
          result: "Sorted **all** of them.",
          errors: [],
        },
      }),
      {
        tab: "details",
        log: [
          { kind: "started", at, session_id: "s", model: null },
          { kind: "tool_use", at, tool: "Read", id: "t1", input: { file_path: "/p/a.md" } },
        ],
      },
    );
    expect(html).toContain('aria-label="Agent summary"');
    expect(html).toContain("Sorted <strong>all</strong> of them.");
    expect(html).toContain("abc123");
    expect(html).toContain('aria-label="Instructions"');
    expect(html).toContain("Sort them");
    expect(html).toContain("Event log (2)");
    expect(html).toContain("Read a.md");
  });

  it("shows a running job with Stop and no changes yet", () => {
    const j = job({ state: "running", last_run: undefined, changes: undefined });
    const html = page(j, { diff: { status: "running" } });
    expect(html).toContain("The agent is working");
    expect(html).toContain(">Stop<");
    expect(html).not.toMatch(/>Approve</);
    expect(html).toContain("The agent is working · $0.25 so far");
    expect(html).toContain("The agent reads this when its current run ends.");
    expect(page(j, { tab: "changes", diff: { status: "running" } })).toContain(
      "Changes show here once the agent stops",
    );
    expect(page(j, { tab: "details" })).toContain("Nothing logged yet.");
  });

  it("explains a job paused at a limit and links to its approval", () => {
    const j = job({
      state: "needs_input",
      budget: { max_cost_usd: 2 },
      cost_total_usd: 2,
      limit_hit: { limit: "max_cost_usd", used: 2, allowed: 2 },
      pending_approval: "p1",
      error: "something odd",
    });
    const html = page(j, { busy: true });
    expect(html).toContain("Paused at a limit");
    expect(html).toContain("Paused at its cost limit: used $2.00, limit $2.00.");
    expect(html).toContain("Decide in Approvals");
    expect(html).toContain("$2.00 of $2.00");
    expect(html).toContain("something odd");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>(<svg[\s\S]*?<\/svg>)?Stop/);
    expect(page(j, { tab: "changes", diff: { status: "error" } })).toContain("could not be read");
  });

  it("shows other limits and states in plain words", () => {
    const time = job({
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
    });
    expect(page(time)).toContain("Paused at its time limit: used 61 s, limit unknown.");
    expect(page(time)).toContain("opus");
    const details = page(time, { tab: "details" });
    expect(details).toContain("with no summary");
    expect(details).toContain("timed out");
    expect(page(time, { tab: "changes" })).toContain("There is no sandbox to show");
    const interrupted = page(job({ state: "interrupted" }), {
      tab: "changes",
      diff: { status: "loading" },
    });
    expect(interrupted).toContain("Loading");
    expect(interrupted).toContain("Interrupted");
    expect(interrupted).toMatch(/>(<svg[\s\S]*?<\/svg>)?Resume</);
    expect(interrupted).toContain(">Discard<");
    expect(page(job({ state: "failed", error: "Agent broke" }))).toContain("Agent broke");
    expect(page(job({ state: "cancelled" }))).toContain("Its work was deleted.");
  });

  it("the app shows the jobs list and an open job from its initial state", () => {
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
    const list = renderToString(
      <App
        {...common}
        initial={{
          workspaces: [{ id: "a", name: "A", type: "personal" }],
          current: "a",
          view: "jobs",
          jobs: [job()],
          vocabulary: { job: { singular: "Agent run", plural: "Agent runs" } },
        }}
      />,
    );
    expect(list).toContain('<h1 class="dk-page-title" id="jobs-title">Agent runs</h1>');
    expect(list).toContain("Tidy the notes");
    // The sidebar counts jobs that wait on the owner, without renaming the item.
    expect(list).toContain('aria-describedby="nav-jobs-count"');
    expect(list).toContain("1 need you");
    const open = renderToString(
      <App
        {...common}
        initial={{
          workspaces: [{ id: "a", name: "A", type: "personal" }],
          current: "a",
          view: "jobs",
          review: { job: job(), log: [], logTotal: 0, diff: { status: "loading" } },
        }}
      />,
    );
    expect(open).toContain("All jobs");
    expectNoInlineStyles(open);
  });
});

describe("post-run tests in the UI (M2-T05)", () => {
  const details = (j: JobView, log: JobLogEntryView[]) => page(j, { tab: "details", log });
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

  it("Details shows the result, the command, and the output as text", () => {
    const html = details(job({ test_run: run("failed", 1) }), [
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
    expect(html).toContain("2.5 s");
    expect(html).toContain("pnpm test --filter &quot;my lib&quot;");
    expect(html).toContain("1 failed &lt;b&gt;x&lt;/b&gt;");
    expect(html).toContain("AssertionError");
    expect(html).toContain("only its end is kept");
    expect(html).not.toContain("<b>");
    expectNoInlineStyles(html);
  });

  it("says when tests are running, and when none ran", () => {
    const running = details(job({ state: "running", last_run: undefined }), [
      { kind: "started", at },
      { kind: "test_started", at, command: ["pnpm", "test"] },
    ]);
    expect(running).toContain("Tests are running.");
    const rerun = details(job({ state: "running", test_run: run("passed", 0) }), [
      { kind: "started", at },
    ]);
    expect(rerun).not.toContain("Tests passed");
    expect(details(job(), [])).toContain("No tests ran for this run.");
    // Output from an earlier run is not shown as this run's.
    const stale = details(job({ test_run: run("passed", 0) }), [
      { kind: "test_finished", at, outcome: "failed", stdout: "OLD OUTPUT" },
      { kind: "started", at },
    ]);
    expect(stale).toContain("Tests passed");
    expect(stale).not.toContain("OLD OUTPUT");
  });
});

describe("approve on the job page (M2-T06)", () => {
  it("says what approving will do, and that it asks first", () => {
    const one = page(job(), { modes: [{ id: "publish", label: "Publish to the shelf" }] });
    expect(one).toMatch(/>Approve</);
    expect(one).toContain(
      "Approving asks you to confirm in Approvals, then: Publish to the shelf.",
    );
    expect(one).not.toContain('id="job-delivery"');
    const two = page(job(), {
      modes: [
        { id: "publish", label: "Publish to the shelf" },
        { id: "copy", label: "Copy out" },
      ],
    });
    expect(two).toContain('id="job-delivery"');
    expect(two).toContain("Copy out");
    expect(page(job())).toContain("then marks it approved. The work stays where it is.");
    expect(page(job({ state: "running" }))).not.toMatch(/>Approve</);
  });

  it("shows a waiting request and the result", () => {
    const waiting = page(
      job({
        delivery: {
          pending_approval: "p1",
          mode: "publish",
          summary: "Publish draft 3 to the shelf",
        },
      }),
    );
    expect(waiting).toContain("Waiting for your decision in Approvals");
    expect(waiting).toContain("Publish draft 3 to the shelf");
    expect(waiting).toContain("Decide in Approvals");
    expect(waiting).not.toMatch(/>Approve</);
    const done = page(
      job({
        state: "approved",
        delivered: { mode: "publish", summary: "Published to the shelf as v3", at },
      }),
    );
    expect(done).toContain('<span data-testid="delivered">Published to the shelf as v3</span>');
    expect(done).toContain("Approved");
    expect(done).not.toContain('data-testid="follow-up"');
  });

  it("says what follows a delivery, and how that ended", () => {
    const next = "After that, a second request asks to announce it.";
    const modes = [{ id: "publish", label: "Publish to the shelf", next }];
    expect(page(job(), { modes })).toContain(`then: Publish to the shelf. ${next}`);

    const after = (follow_up: JobView["follow_up"]) =>
      page(
        job({
          state: "approved",
          delivered: { mode: "publish", summary: "Published", at },
          follow_up,
        }),
      );
    const title = "Announce it";
    const waiting = after({ request: "p2", title });
    expect(waiting).toContain("Waiting for your decision in Approvals: Announce it");
    expect(waiting).toContain("Decide in Approvals");

    const url = "https://example.test/7";
    const sent = after({ request: "p2", title, result: { kind: "sent", url } });
    expect(sent).toContain("Done: Announce it");
    expect(sent).toContain(`<a href="${url}" target="_blank" rel="noopener noreferrer">`);
    expect(sent).not.toContain("Decide in Approvals");
    const odd = { kind: "sent", url: "javascript:alert(1)" };
    expect(after({ request: "p2", title, result: odd })).not.toContain("javascript:");

    const ended = (kind: string, reason?: string) =>
      after({ request: "p2", title, result: { kind, ...(reason ? { reason } : {}) } });
    expect(ended("rejected")).toContain("You rejected this: Announce it");
    expect(ended("expired")).toContain("Expired before you decided: Announce it");
    expect(ended("failed", "no such shelf")).toContain("nothing was sent: no such shelf");
    expect(ended("uncertain")).toContain("may or may not have gone through");
    // No request could be made: the job's error says why.
    expect(after({ request: null, title })).not.toContain('data-testid="follow-up"');
  });
});
