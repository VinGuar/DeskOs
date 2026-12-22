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

const panel = (page: Page) => page.getByRole("complementary", { name: "Ask panel" });

test("the chat panel opens over a view, answers with citations, and runs proposals on click", async ({
  page,
}) => {
  const violations = await open(page);
  await page.getByRole("button", { name: "Queue", exact: true }).click();
  await expect(page.getByRole("region", { name: "Queue" })).toBeVisible();

  // Ctrl+J opens the panel over the queue; the queue stays underneath (AC6).
  await page.keyboard.press("Control+j");
  const ask = panel(page);
  await expect(ask).toBeVisible();
  await expect(page.getByRole("region", { name: "Queue" })).toBeVisible();
  const box = ask.getByRole("textbox", { name: "Ask about this workspace" });
  await expect(box).toBeFocused();
  await box.fill("When is the budget due?");
  await box.press("Enter");

  const answer = ask.locator('[data-role="assistant"][data-status="complete"]');
  await expect(answer).toContainText("The budget is due Friday");
  // Proposal blocks never show as text.
  await expect(answer).not.toContainText("::: proposal");
  await answer.getByText("What was sent").click();
  await expect(answer).toContainText("Sent to Fake model");
  await expect(answer).toContainText("Budget plan");

  // A citation opens its source in the view under the panel (AC1).
  await answer.getByRole("button", { name: "Source S1: Budget plan" }).click();
  const source = page.getByRole("region", { name: "Source" });
  await expect(source).toContainText("Sam has the numbers.");
  await expect(ask).toBeVisible();

  // Work item: one click creates it; Open shows it.
  const item = ask.getByRole("region", { name: "Suggestion: Work item: Send the budget" });
  await expect(item).toContainText("Due 2026-12-23");
  await item.getByRole("button", { name: "Create work item" }).click();
  await expect(item.getByTestId("proposal-status")).toContainText("Work item created.");
  await item.getByRole("button", { name: "Open" }).click();
  await expect(source).toContainText("Send the budget");
  await expect(source).toContainText("Finish the numbers first.");

  // Note: edit it first, then save.
  // The card takes the edited title, so find it by kind.
  const note = ask.locator('[data-kind="note"]');
  await expect(note).toHaveAccessibleName("Suggestion: Note: Budget summary");
  await note.getByRole("button", { name: "Edit" }).click();
  await note.getByLabel("Title").fill("Budget in short");
  await note.getByRole("button", { name: "Save note" }).click();
  await expect(note.getByTestId("proposal-status")).toContainText("Saved as a note.");
  await expect(note).toHaveAccessibleName("Suggestion: Note: Budget in short");
  await note.getByRole("button", { name: "Open" }).click();
  await expect(source.getByRole("heading", { name: "Budget in short" })).toBeVisible();

  // Job: opens the new job form filled in, and creates nothing.
  const before = await jobCount(page);
  const job = ask.getByRole("region", { name: "Suggestion: Job: Count the harvest" });
  await job.getByRole("button", { name: "Open job form" }).click();
  await expect(panel(page)).toBeHidden();
  await expect(page.getByLabel("Title")).toHaveValue("Count the harvest");
  await expect(page.getByLabel("Instructions for the agent")).toHaveValue(
    "Write the counts to harvest.md",
  );
  expect(await jobCount(page)).toBe(before);

  // Escape closes the panel and keeps the view (AC6).
  await page.keyboard.press("Control+j");
  await expect(panel(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(page.getByLabel("Instructions for the agent")).toBeVisible();

  // Dismissed and accepted proposals stay decided after a reload.
  await page.reload();
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Conversations" })
    .getByRole("button", { name: "When is the budget due?", exact: true })
    .click();
  const chat = page.getByRole("region", { name: "Chat" });
  await expect(
    chat
      .getByRole("region", { name: "Suggestion: Work item: Send the budget" })
      .getByTestId("proposal-status"),
  ).toContainText("Work item created.");
  expect(violations).toEqual([]);
});

test("the palette asks the typed question, Stop ends an answer, and delete removes a conversation", async ({
  page,
}) => {
  const violations = await open(page);
  await page.getByRole("button", { name: "Dashboard" }).click();

  // Palette "Ask: ..." opens the panel and asks it.
  await page.keyboard.press("Control+k");
  await page.getByRole("textbox", { name: "Search commands" }).fill("what is on today");
  await page.getByRole("button", { name: "Ask: what is on today" }).click();
  const ask = panel(page);
  await expect(ask).toBeVisible();
  await expect(ask.locator('[data-role="assistant"][data-status="complete"]')).toContainText(
    "You asked: what is on today",
  );
  await ask.getByRole("button", { name: "Close" }).click();
  await expect(ask).toBeHidden();

  // The Chat view: a slow answer streams and Stop ends it.
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  const chat = page.getByRole("region", { name: "Chat" });
  await chat.getByRole("button", { name: "New conversation" }).click();
  const box = chat.getByRole("textbox", { name: "Ask about this workspace" });
  await box.fill("Take your time with this one");
  await chat.getByRole("button", { name: "Send" }).click();
  await expect(chat.locator('[data-status="streaming"]')).toContainText("Thinking it over");
  await chat.getByRole("button", { name: "Stop" }).click();
  await expect(chat.locator('[data-role="assistant"][data-status="cancelled"]')).toContainText(
    "Stopped.",
  );

  // Delete asks once more, then the conversation is gone, also after a reload (AC7).
  const list = page.getByRole("navigation", { name: "Conversations" });
  const title = "Take your time with this one";
  await list.getByRole("button", { name: `Delete ${title}` }).click();
  await list.getByRole("button", { name: "Delete for good" }).click();
  await expect(list.getByRole("button", { name: title, exact: true })).toHaveCount(0);
  await page.reload();
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Home projects" });
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await expect(list.getByRole("button", { name: "what is on today", exact: true })).toBeVisible();
  await expect(list.getByRole("button", { name: title, exact: true })).toHaveCount(0);
  expect(violations).toEqual([]);
});

test("the panel opens from every view by hotkey and palette, keeps the view, and Escape closes it (AC6)", async ({
  page,
}) => {
  const violations = await open(page);
  // Each view is a region named after it; it must stay shown under the panel.
  const views = ["Dashboard", "Queue", "Chat", "Approvals", "Audit log"];
  for (const name of views) {
    const underneath = () => page.getByRole("main").getByRole("region", { name, exact: true });
    await page.getByRole("button", { name, exact: true }).click();
    await expect(underneath()).toBeVisible();
    // Hotkey.
    await page.keyboard.press("Control+j");
    await expect(panel(page), name).toBeVisible();
    await expect(
      panel(page).getByRole("textbox", { name: "Ask about this workspace" }),
    ).toBeFocused();
    await expect(underneath()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel(page), name).toBeHidden();
    // Palette.
    await page.keyboard.press("Control+k");
    await page.getByRole("textbox", { name: "Search commands" }).fill("Ask");
    await page
      .getByRole("list", { name: "Commands" })
      .getByRole("button", { name: /^Ask\s*Ctrl J$/ })
      .click();
    await expect(panel(page), name).toBeVisible();
    await expect(underneath()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel(page), name).toBeHidden();
  }
  // Focus goes back where it was before the panel opened.
  await page.getByRole("button", { name: "Queue", exact: true }).focus();
  await page.keyboard.press("Control+j");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Queue", exact: true })).toBeFocused();
  expect(violations).toEqual([]);
});

test("with AI off, Ask says why and cannot be used", async ({ page }) => {
  const violations = await open(page, "Day job");
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  const chat = page.getByRole("region", { name: "Chat" });
  await expect(chat.getByRole("status").first()).toContainText("AI is off");
  await expect(chat.getByRole("textbox", { name: "Ask about this workspace" })).toBeDisabled();
  expect(violations).toEqual([]);
});
