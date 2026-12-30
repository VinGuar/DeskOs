import { expect, type Page, test } from "@playwright/test";

/** Work items and "where I left off" (F3), most of it in a workspace where AI is off (AC2). */

const port = Number(process.env.DESKOS_E2E_PORT);
const token = process.env.DESKOS_E2E_TOKEN as string;
const control = `http://127.0.0.1:${port + 1}`;

async function open(page: Page, workspace = "Day job"): Promise<void> {
  await page.goto(`/#token=${token}`);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: workspace });
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: "Work items", exact: true })
    .click();
}

const brief = (page: Page) => page.getByRole("region", { name: "Where you left off" });
const part = (page: Page, name: string) => brief(page).getByRole("region", { name, exact: true });

test("a brief tells where the owner left off, and follows along", async ({ page }) => {
  const violations: string[] = [];
  page.on("console", (msg) => {
    if (/Content Security Policy|Refused to/i.test(msg.text())) violations.push(msg.text());
  });
  await open(page);
  const table = page.getByRole("table", { name: "Work items" });
  // Unfinished first.
  await expect(table.locator("tbody tr")).toContainText(["Repair the pond", "Paint the fence"]);
  await table.getByRole("button", { name: "Repair the pond" }).click();

  // Plain text, also when it looks like markup.
  await expect(part(page, "Last thing done")).toContainText("Drained the <b>pond</b>");
  await expect(part(page, "In the way")).toContainText("The liner has not come");
  await expect(part(page, "Next step")).toContainText("Call the shop about the liner");
  await expect(part(page, "Summary").getByRole("button", { name: "Summarize" })).toBeDisabled();
  await expect(part(page, "Summary")).toContainText("AI is off");

  // A note written by hand shows up without a reload, and opens.
  const res = await fetch(`${control}/thread?title=Pump`, { method: "POST" });
  expect(res.ok).toBe(true);
  const link = part(page, "Where it stands").getByRole("button", { name: /^Open .*Pump/ });
  await expect(link).toBeVisible({ timeout: 20_000 });
  await link.click();
  const source = page.getByRole("region", { name: "Source" });
  await expect(source.getByRole("heading", { name: "Pump" })).toBeVisible();
  await source.getByRole("button", { name: "Back" }).click();
  await expect(brief(page).getByRole("heading", { name: "Repair the pond" })).toBeVisible();
  await brief(page).getByRole("button", { name: "Work items" }).click();
  await expect(table).toBeVisible();
  expect(violations).toEqual([]);
});

test("restore opens the mode chosen for a work item, from its page and the palette", async ({
  page,
}) => {
  const opened = async () => {
    const res = await fetch(`${control}/desk`);
    const { calls } = (await res.json()) as { calls: { op: string; target?: string }[] };
    return calls.filter((c) => JSON.stringify(c).includes("Planner")).length;
  };
  await open(page);
  await page.getByRole("button", { name: "Repair the pond" }).click();
  await brief(page).getByRole("combobox", { name: "Mode" }).selectOption({ label: "Garden desk" });
  const restore = brief(page).getByRole("button", { name: "Restore" });
  await expect(restore).toBeEnabled();
  const before = await opened();
  await restore.click();
  await expect.poll(opened).toBeGreaterThan(before);

  // The choice is in the note, so it is there after a reload.
  await page.reload();
  await open(page);
  await page.getByRole("button", { name: /^Approvals/ }).click();
  await page.keyboard.press("Control+k");
  await page.keyboard.type("restore: repair");
  const again = await opened();
  await page.keyboard.press("Enter");
  await expect(brief(page).getByRole("combobox", { name: "Mode" })).toHaveValue("garden-desk");
  await expect.poll(opened).toBeGreaterThan(again);
});

test("a summary is written when asked for, and leads to its facts", async ({ page }) => {
  await open(page, "Home projects");
  await page.getByRole("button", { name: "Oil the gate" }).click();
  const summary = part(page, "Summary");
  // "again" when this runs a second time on the same daemon.
  await summary.getByRole("button", { name: /^Summarize/ }).click();
  await expect(summary).toContainText("Written by AI (fake-model)");
  await expect(summary).toContainText("You asked which oil to use.");
  await expect(summary).toContainText("The gate is still open.");
  // No fact names a price.
  await expect(summary).not.toContainText("900");
  await expect(part(page, "Where it stands")).toContainText("Which oil for hinges");

  // It is kept, and each sentence opens what it follows from.
  await page.reload();
  await open(page, "Home projects");
  await page.getByRole("button", { name: "Oil the gate" }).click();
  await expect(summary.getByRole("button", { name: "Summarize again" })).toBeEnabled();
  await summary.getByRole("button", { name: /^Open .*Which oil for hinges/ }).click();
  await expect(
    page
      .getByRole("region", { name: "Source" })
      .getByRole("heading", { name: "Which oil for hinges" }),
  ).toBeVisible();
});

test("a summary can be stopped, also after leaving the page", async ({ page }) => {
  await open(page, "Home projects");
  await page.getByRole("button", { name: "Sort the seeds" }).click();
  const summary = part(page, "Summary");
  await summary.getByRole("button", { name: "Summarize" }).click();
  await expect(summary.getByRole("status")).toContainText("Writing a summary");
  await brief(page).getByRole("button", { name: "Work items" }).click();
  await page.getByRole("button", { name: "Sort the seeds" }).click();
  await summary.getByRole("button", { name: "Stop" }).click();
  await expect(summary.getByRole("button", { name: "Summarize" })).toBeEnabled();
  await expect(summary).not.toContainText("Written by AI");
  await expect(summary.getByRole("status")).toHaveCount(0);
});

test("the palette opens a brief, and another workspace shows none of it", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("table", { name: "Work items" })).toBeVisible();
  await page.getByRole("button", { name: /^Approvals/ }).click();
  await page.keyboard.press("Control+k");
  const commands = page.getByRole("list", { name: "Commands" });
  await expect(commands.getByText("Work item: Repair the pond")).toBeVisible();
  await expect(commands.getByText("Paint the fence")).toHaveCount(0);
  await page.keyboard.type("repair the pond");
  await page.keyboard.press("Enter");
  await expect(brief(page).getByRole("heading", { name: "Repair the pond" })).toBeVisible();

  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Garden club" });
  await expect(page.getByText("No work items yet")).toBeVisible();
  await expect(page.getByText("Repair the pond")).toHaveCount(0);
});
