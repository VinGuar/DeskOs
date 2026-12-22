import { expect, type Page, test } from "@playwright/test";

const token = process.env.DESKOS_E2E_TOKEN as string;

/** Opens the shell on a workspace and fails the test on any CSP violation. */
async function open(page: Page, workspace = "Home projects"): Promise<string[]> {
  const violations: string[] = [];
  page.on("console", (msg) => {
    if (/Content Security Policy|Refused to/i.test(msg.text())) violations.push(msg.text());
  });
  await page.goto(`/#token=${token}`);
  const switcher = page.getByRole("combobox", { name: "Workspace" });
  await expect(switcher).toBeVisible();
  await switcher.selectOption({ label: workspace });
  return violations;
}

async function jobCount(page: Page): Promise<number> {
  const res = await page.request.get("/api/workspaces/home/jobs", {
    headers: { authorization: `Bearer ${token}` },
  });
  return ((await res.json()) as { jobs: unknown[] }).jobs.length;
}

test("Home's assistant talks by default, and makes a job only with Agent on", async ({ page }) => {
  const violations = await open(page);
  await page.getByRole("button", { name: "Home", exact: true }).click();
  const home = page.getByRole("main").getByRole("region", { name: "Home" });
  await expect(home.getByRole("complementary", { name: "Jobs" })).toContainText("None yet.");

  // Agent off: a plain answer, no job card, no job.
  const before = await jobCount(page);
  const box = home.getByRole("textbox", { name: "Ask about this workspace" });
  await box.fill("When is the budget due?");
  await box.press("Enter");
  const first = home.locator('[data-role="assistant"][data-status="complete"]').first();
  await expect(first).toContainText("The budget is due Friday");
  await expect(home.locator('[data-kind="note"]')).toHaveCount(1);
  await expect(home.locator('[data-kind="job"]')).toHaveCount(0);

  // Agent on: one card, filled in, and still nothing runs until Start.
  await home.getByRole("checkbox", { name: "Agent" }).check();
  await home.getByRole("textbox", { name: "Describe the job" }).fill("Do the beans too.");
  await home.getByRole("button", { name: "Send" }).click();
  const card = home.getByRole("region", { name: "Suggestion: Job: Count the harvest" });
  await expect(card).toContainText("Write the counts to harvest.md. Do the beans too.");
  await expect(home.getByRole("checkbox", { name: "Agent" })).not.toBeChecked();
  expect(await jobCount(page)).toBe(before);

  await card.getByRole("button", { name: "Start job" }).click();
  await expect(card.getByTestId("proposal-status")).toContainText(
    /Queued|Starting|Running|started/,
  );
  expect(await jobCount(page)).toBe(before + 1);
  const side = home.getByRole("complementary", { name: "Jobs" });
  await expect(side.getByRole("button", { name: "Count the harvest" })).toBeVisible();

  // The conversation goes on without touching the job.
  await home.getByRole("textbox", { name: "Ask about this workspace" }).fill("Thanks");
  await home.getByRole("button", { name: "Send" }).click();
  await expect(home.locator('[data-role="assistant"]').last()).toContainText("You asked: Thanks");
  expect(await jobCount(page)).toBe(before + 1);

  // Talking to the agent happens in the job: a message sent while it works
  // waits, then the agent continues in the same session.
  await card.getByRole("button", { name: "Open job" }).click();
  await expect(page.getByRole("heading", { name: "Count the harvest" })).toBeVisible();
  const chat = page.getByRole("region", { name: "Conversation" });
  await expect(chat.locator('[data-role="owner"]').first()).toContainText("Do the beans too.");
  await expect(page.getByTestId("job-state")).toHaveText("Running", { timeout: 15_000 });
  await chat.getByLabel("Message the agent").fill("Add the squash as well.");
  await chat.getByRole("button", { name: "Send" }).click();
  const mine = chat.locator('[data-role="owner"]').last();
  await expect(mine).toContainText("Add the squash as well.");
  await expect(mine).toContainText("Waiting for the current run to end");
  await expect(chat.locator('[data-role="run"]')).toHaveCount(2, { timeout: 15_000 });
  await expect(page.getByTestId("job-state")).toHaveText("Ready for review", { timeout: 15_000 });
  // The message shows as sent once the agent took it.
  await expect(mine).not.toContainText("Waiting for the current run");
  expect(violations).toEqual([]);
});
