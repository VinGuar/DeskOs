import { expect, type Page, test } from "@playwright/test";

const token = process.env.DESKOS_E2E_TOKEN as string;

/** Opens the shell with the token link and fails the test on any CSP violation. */
async function open(page: Page): Promise<string[]> {
  const violations: string[] = [];
  page.on("console", (msg) => {
    if (/Content Security Policy|Refused to/i.test(msg.text())) violations.push(msg.text());
  });
  await page.goto(`/#token=${token}`);
  await expect(page.getByRole("combobox", { name: "Workspace" })).toBeVisible();
  return violations;
}

/**
 * Makes a job through the daemon, as Home's assistant does on Start, then
 * opens it from the Queue. The UI has no job form.
 */
async function startJob(
  page: Page,
  title: string,
  extra: { test_command?: string[]; budget?: { max_cost_usd: number } } = {},
): Promise<void> {
  const res = await page.request.post("/api/workspaces/home/jobs", {
    headers: { authorization: `Bearer ${token}` },
    data: {
      title,
      instructions: "Write the counts to harvest.md",
      provider: "core.scratch",
      ...extra,
    },
  });
  expect(res.ok()).toBe(true);
  await page.getByRole("button", { name: "Queue" }).click();
  await page.locator("tr", { hasText: title }).getByRole("button", { name: title }).click();
}

test("review a job's changes and log, ask for changes, then reject it", async ({ page }) => {
  const violations = await open(page);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await page.getByRole("button", { name: "Queue" }).click();
  // No form: jobs are made in Home's assistant.
  await expect(page.getByRole("region", { name: "Queue" }).locator("form")).toHaveCount(0);
  await startJob(page, "Tally the harvest", { budget: { max_cost_usd: 2 } });

  // The review opens and follows the job live to review.
  await expect(page.getByRole("heading", { name: "Tally the harvest" })).toBeVisible();
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review", { timeout: 15_000 });
  await expect(page.getByRole("region", { name: "Agent summary" })).toContainText(
    "Counted the harvest.",
  );
  const files = page.getByRole("list", { name: "Files changed" });
  await expect(files).toContainText("harvest.md");
  await expect(files).toContainText("+2");
  await expect(page.getByRole("figure", { name: "Patch" })).toContainText("+Tomatoes: 12");
  const log = page.getByRole("region", { name: "Event log" });
  await expect(log).toContainText("Agent started");
  await expect(log).toContainText("Agent stopped: success, $0.12");
  await expect(page.getByText("$0.12 of $2.00")).toBeVisible();
  // The workspace's test command ran in the sandbox after the agent.
  const tests = page.getByRole("region", { name: "Tests" });
  await expect(page.getByTestId("test-outcome")).toHaveText("Tests passed");
  await tests.getByText("Output", { exact: true }).click();
  await expect(tests).toContainText("checked 2 lines");
  await expect(log).toContainText("Tests passed");

  // Request changes: the same session runs again and comes back to review.
  const transcript = page.getByRole("region", { name: "Transcript" });
  await transcript.getByLabel(/Message the agent/).fill("Add the squash too.");
  await transcript.getByRole("button", { name: "Send" }).click();
  // The job chat shows the owner's reply as its own turn.
  await expect(transcript.locator('[data-role="user"]').last()).toContainText(
    "Add the squash too.",
  );
  await expect(log.locator('[data-kind="started"]')).toHaveCount(2, { timeout: 15_000 });
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review");
  await expect(page.getByText("$0.24 of $2.00")).toBeVisible();

  await page.getByRole("button", { name: "Reject and delete the work" }).click();
  await expect(page.getByTestId("job-state")).toHaveText("Rejected");
  await expect(page.getByText("There is no sandbox to show.")).toBeVisible();
  await expect(transcript.getByRole("textbox")).toHaveCount(0);

  await page.getByRole("button", { name: "Back to queue" }).click();
  const row = page.locator("tr", { hasText: "Tally the harvest" });
  await expect(row).toContainText("Rejected");
  await expect(row).toContainText("$0.24");

  // The other workspace never sees it.
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Day job" });
  await expect(page.getByText("No jobs yet.")).toBeVisible();
  expect(violations).toEqual([]);
});

test("a job's own test command runs instead, and a failure shows its output", async ({ page }) => {
  const violations = await open(page);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await startJob(page, "Check the beds", {
    test_command: ["node", "-e", "console.error('beds missing'); process.exit(4)"],
  });
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review", { timeout: 15_000 });
  await expect(page.getByTestId("test-outcome")).toHaveText("Tests failed (exit code 4)");
  const tests = page.getByRole("region", { name: "Tests" });
  // Open by default when tests fail.
  await expect(tests).toContainText("beds missing");
  expect(violations).toEqual([]);
});

test("approve asks in Approvals first; deciding there approves the job", async ({ page }) => {
  const violations = await open(page);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await startJob(page, "Plan the beds");
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review", { timeout: 15_000 });

  const approval = page.getByRole("region", { name: "Approval" });
  await expect(approval).toContainText("then marks it approved");
  await approval.getByRole("button", { name: "Approve" }).click();
  // Nothing is approved yet: the request waits in Approvals.
  await expect(
    page.getByRole("status").filter({ hasText: "Waiting for your decision" }),
  ).toBeVisible();
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review");
  await page.getByRole("button", { name: "Decide in Approvals" }).click();

  const request = page.locator("[data-pending-id]", { hasText: 'Approve "Plan the beds"' });
  await expect(request).toContainText("job.deliver");
  await request.getByRole("button", { name: "Approve" }).click();
  await expect(request).toHaveCount(0);

  await page.getByRole("button", { name: "Queue" }).click();
  const row = page.locator("tr", { hasText: "Plan the beds" });
  await expect(row).toContainText("Approved");
  await row.getByRole("button", { name: "Plan the beds" }).click();
  await expect(page.getByTestId("delivered")).toHaveText(
    "Approved. The work stays in its sandbox.",
  );
  expect(violations).toEqual([]);
});

test("the job chat follows a running job live, and Stop cancels it", async ({ page }) => {
  const violations = await open(page);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await startJob(page, "Weigh the squash");

  const transcript = page.getByRole("region", { name: "Transcript" });
  await expect(transcript.locator('[data-role="user"]').first()).toContainText(
    "Write the counts to harvest.md",
  );
  // The agent's message shows while it still runs: no reload, no state change.
  await expect(transcript.locator('[data-role="assistant"]')).toContainText(
    "Counted the harvest.",
    { timeout: 15_000 },
  );
  await expect(page.getByTestId("job-state")).toHaveText("Running");
  await expect(transcript).toContainText("The agent is working.");
  // While it works the owner can write to it; Stop cancels.
  await expect(transcript.getByLabel(/Message the agent/)).toBeVisible();

  await transcript.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByTestId("job-state")).toHaveText("Cancelled");
  await expect(transcript).toContainText("The agent is done");
  await expect(transcript.getByRole("button", { name: "Stop" })).toHaveCount(0);
  expect(violations).toEqual([]);
});
