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

const jobsNav = (page: Page) => page.getByRole("button", { name: "Jobs", exact: true });
const tab = (page: Page, name: string) => page.getByRole("tab", { name });

/**
 * Makes a job through the daemon, as Home's assistant does on Start, then
 * opens it from the Jobs list. The UI has no job form.
 */
async function startJob(
  page: Page,
  title: string,
  extra: { test_command?: string[]; budget?: { max_cost_usd: number }; provider?: string } = {},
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
  await jobsNav(page).click();
  await page.locator("tr", { hasText: title }).getByRole("button", { name: title }).click();
}

test("review a job's changes and log, ask for changes, then reject it", async ({ page }) => {
  const violations = await open(page);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await jobsNav(page).click();
  // No form: jobs are made in Home's assistant.
  const list = page.getByRole("region", { name: "Jobs", exact: true });
  await expect(list).toBeVisible();
  await expect(list.locator("form")).toHaveCount(0);
  await startJob(page, "Tally the harvest", { budget: { max_cost_usd: 2 } });

  // The job page opens and follows the job live to review.
  await expect(page.getByRole("heading", { name: "Tally the harvest" })).toBeVisible();
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review", { timeout: 15_000 });
  await expect(page.getByText("$0.12 of $2.00").first()).toBeVisible();

  // Changes: the files and the patch.
  await tab(page, "Changes").click();
  const files = page.getByRole("list", { name: "Files changed" });
  await expect(files).toContainText("harvest.md");
  await expect(files).toContainText("+2");
  await expect(page.getByRole("figure", { name: "Patch" })).toContainText("+Tomatoes: 12");

  // Details: the agent's summary, the tests DeskOS ran, and the event log.
  await tab(page, "Details").click();
  await expect(page.getByRole("region", { name: "Agent summary" })).toContainText(
    "Counted the harvest.",
  );
  const tests = page.getByRole("region", { name: "Tests" });
  await expect(page.getByTestId("test-outcome")).toHaveText("Tests passed");
  await tests.getByText("Output", { exact: true }).click();
  await expect(tests).toContainText("checked 2 lines");
  const log = page.getByRole("region", { name: "Event log" });
  await log.getByText(/^Event log/).click();
  await expect(log).toContainText("Agent started");
  await expect(log).toContainText("Agent stopped: success, $0.12");
  await expect(log).toContainText("Tests passed");

  // Request changes: the same session runs again and comes back to review.
  await page.getByRole("button", { name: "Request changes" }).click();
  const chat = page.getByRole("region", { name: "Conversation" });
  const reply = chat.getByLabel("Message the agent");
  await expect(reply).toBeFocused();
  await reply.fill("Add the squash too.");
  await chat.getByRole("button", { name: "Send" }).click();
  // The job chat shows the owner's reply as its own turn.
  await expect(chat.locator('[data-role="owner"]').last()).toContainText("Add the squash too.");
  await expect(chat.locator('[data-role="run"]')).toHaveCount(2, { timeout: 15_000 });
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review");
  await expect(page.getByText("$0.24 of $2.00").first()).toBeVisible();

  // Reject asks once more, then deletes the work.
  const status = page.getByRole("region", { name: "Status" });
  await status.getByRole("button", { name: "Reject", exact: true }).click();
  await status.getByRole("button", { name: "Reject and delete" }).click();
  await expect(page.getByTestId("job-state")).toHaveText("Rejected");
  await expect(chat.getByRole("textbox")).toHaveCount(0);
  await tab(page, "Changes").click();
  await expect(page.getByText("There is no sandbox to show")).toBeVisible();

  await page.getByRole("button", { name: "All jobs" }).click();
  const row = page.locator("tr", { hasText: "Tally the harvest" });
  await expect(row).toContainText("Rejected");
  await expect(row).toContainText("$0.24");

  // The other workspace never sees it.
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Day job" });
  await expect(page.getByText("No jobs yet")).toBeVisible();
  expect(violations).toEqual([]);
});

test("a job's own test command runs instead, and a failure shows its output", async ({ page }) => {
  const violations = await open(page);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await startJob(page, "Check the beds", {
    test_command: ["node", "-e", "console.error('beds missing'); process.exit(4)"],
  });
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review", { timeout: 15_000 });
  // The conversation shows the result too.
  await expect(page.getByRole("region", { name: "Conversation" })).toContainText(
    "Tests failed (exit code 4)",
  );
  await tab(page, "Details").click();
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

  const status = page.getByRole("region", { name: "Status" });
  await expect(status).toContainText("then marks it approved");
  await status.getByRole("button", { name: "Approve" }).click();
  // Nothing is approved yet: the request waits in Approvals.
  await expect(status).toContainText("Waiting for your decision in Approvals");
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review");
  await status.getByRole("button", { name: "Decide in Approvals" }).click();

  const request = page.locator("[data-pending-id]", { hasText: 'Approve "Plan the beds"' });
  await expect(request).toContainText("job.deliver");
  await request.getByRole("button", { name: "Approve" }).click();
  await expect(request).toHaveCount(0);

  await jobsNav(page).click();
  const row = page.locator("tr", { hasText: "Plan the beds" });
  await expect(row).toContainText("Approved");
  await row.getByRole("button", { name: "Plan the beds" }).click();
  await expect(page.getByTestId("delivered")).toHaveText("The work stays in its sandbox.");
  expect(violations).toEqual([]);
});

test("the job chat follows a running job live, and Stop cancels it", async ({ page }) => {
  const violations = await open(page);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await startJob(page, "Weigh the squash");

  const chat = page.getByRole("region", { name: "Conversation" });
  await expect(chat.locator('[data-role="owner"]').first()).toContainText(
    "Write the counts to harvest.md",
  );
  // The agent's message shows while it still runs: no reload, no state change.
  await expect(chat.locator('[data-role="agent"]')).toContainText("Counted the harvest.", {
    timeout: 15_000,
  });
  await expect(page.getByTestId("job-state")).toHaveText("Running");
  await expect(chat).toContainText("The agent is working");
  // While it works the owner can write to it; Stop asks once more, then cancels.
  await expect(chat.getByLabel("Message the agent")).toBeVisible();

  const status = page.getByRole("region", { name: "Status" });
  await status.getByRole("button", { name: "Stop" }).click();
  await status.getByRole("button", { name: "Stop and delete" }).click();
  await expect(page.getByTestId("job-state")).toHaveText("Cancelled");
  await expect(chat).toContainText("The agent is done");
  await expect(status.getByRole("button", { name: "Stop" })).toHaveCount(0);
  expect(violations).toEqual([]);
});

test("after an approved push, the job page follows the pull request", async ({ page }) => {
  const violations = await open(page);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await startJob(page, "Share the harvest", { provider: "shed.folder" });
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review", { timeout: 15_000 });

  const status = page.getByRole("region", { name: "Status" });
  const decide = status.getByRole("button", { name: "Decide in Approvals" });
  const openJob = async () => {
    await jobsNav(page).click();
    await page.getByRole("button", { name: "Share the harvest" }).click();
  };
  await expect(status).toContainText("then: Push to github.com/acme/garden. After that,");
  await status.getByRole("button", { name: "Approve" }).click();
  await decide.click();
  const push = page.locator("[data-pending-id]", { hasText: 'Approve "Share the harvest"' });
  await push.getByRole("button", { name: "Approve" }).click();

  // The second request waits; the job page says so.
  const pull = page.locator("[data-pending-id]", { hasText: "Open a pull request for" });
  await expect(pull).toContainText("Counted the harvest.");
  await openJob();
  await expect(page.getByTestId("delivered")).toHaveText(
    "Pushed the harvest to github.com/acme/garden",
  );
  const followUp = page.getByTestId("follow-up");
  await expect(followUp).toContainText("Waiting for your decision in Approvals");
  await decide.click();
  await pull.getByRole("button", { name: "Approve" }).click();
  await expect(pull).toHaveCount(0);

  await openJob();
  await expect(followUp).toContainText('Done: Open a pull request for "Share the harvest"');
  await expect(followUp.getByRole("link")).toHaveAttribute(
    "href",
    "https://github.com/acme/garden/pull/7",
  );
  await expect(decide).toHaveCount(0);
  expect(violations).toEqual([]);
});
