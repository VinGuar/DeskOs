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

test("create a job, review its changes and log, request changes, then reject it", async ({
  page,
}) => {
  const violations = await open(page);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await page.getByRole("button", { name: "Queue" }).click();
  await expect(page.getByText("No jobs yet.")).toBeVisible();

  await page.getByText("New job").click();
  await page.getByLabel("Title").fill("Count the harvest");
  await page.getByLabel("Instructions for the agent").fill("Write the counts to harvest.md");
  await expect(page.getByLabel(/Where it works/)).toHaveValue("core.scratch");
  await expect(page.getByText(/Leave empty to use this workspace's/)).toBeVisible();
  await page.getByLabel("Cost, USD").fill("abc");
  await page.getByRole("button", { name: "Start job" }).click();
  await expect(page.getByRole("alert")).toContainText("positive numbers");
  await page.getByLabel("Cost, USD").fill("2");
  await page.getByRole("button", { name: "Start job" }).click();

  // The review opens and follows the job live to review.
  await expect(page.getByRole("heading", { name: "Count the harvest" })).toBeVisible();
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
  await page.getByLabel(/Request changes/).fill("Add the squash too.");
  await page.getByRole("button", { name: "Send changes" }).click();
  // The job chat shows the owner's reply as its own turn.
  const transcript = page.getByRole("region", { name: "Transcript" });
  await expect(transcript.locator('[data-role="user"]').last()).toContainText(
    "Add the squash too.",
  );
  await expect(log.locator('[data-kind="started"]')).toHaveCount(2, { timeout: 15_000 });
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review");
  await expect(page.getByText("$0.24 of $2.00")).toBeVisible();

  await page.getByRole("button", { name: "Reject and delete the work" }).click();
  await expect(page.getByTestId("job-state")).toHaveText("Rejected");
  await expect(page.getByText("There is no sandbox to show.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send changes" })).toHaveCount(0);

  await page.getByRole("button", { name: "Back to queue" }).click();
  const row = page.locator("tr", { hasText: "Count the harvest" });
  await expect(row).toContainText("Rejected");
  await expect(row).toContainText("$0.24");

  // The other workspace never sees it.
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Day job" });
  await expect(page.getByText("No jobs yet.")).toBeVisible();
  expect(violations).toEqual([]);
});

test("the command palette opens the new job form", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Control+k");
  await page.getByRole("textbox", { name: "Search commands" }).fill("new job");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Instructions for the agent")).toBeVisible();
});

test("a job's own test command runs instead, and a failure shows its output", async ({ page }) => {
  const violations = await open(page);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await page.getByRole("button", { name: "Queue" }).click();
  await page.getByText("New job").click();
  await page.getByLabel("Title").fill("Check the beds");
  await page.getByLabel("Instructions for the agent").fill("Write the counts to harvest.md");
  await page
    .getByLabel(/Test command/)
    .fill(`node -e "console.error('beds missing'); process.exit(4)"`);
  await page.getByRole("button", { name: "Start job" }).click();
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
  await page.getByRole("button", { name: "Queue" }).click();
  await page.getByText("New job").click();
  await page.getByLabel("Title").fill("Plan the beds");
  await page.getByLabel("Instructions for the agent").fill("Write the counts to harvest.md");
  await page.getByRole("button", { name: "Start job" }).click();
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
  await page.getByRole("button", { name: "Queue" }).click();
  await page.getByText("New job").click();
  await page.getByLabel("Title").fill("Weigh the squash");
  await page.getByLabel("Instructions for the agent").fill("Write the counts to harvest.md");
  await page.getByRole("button", { name: "Start job" }).click();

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
  await expect(transcript.getByRole("textbox")).toHaveCount(0);

  await transcript.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByTestId("job-state")).toHaveText("Cancelled");
  await expect(transcript).toContainText("Replies are closed");
  await expect(transcript.getByRole("button", { name: "Stop" })).toHaveCount(0);
  expect(violations).toEqual([]);
});
