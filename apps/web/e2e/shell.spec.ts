import { expect, type Page, test } from "@playwright/test";

const port = Number(process.env.DESKOS_E2E_PORT);
const token = process.env.DESKOS_E2E_TOKEN as string;
const control = `http://127.0.0.1:${port + 1}`;

async function seed(workspace: string, title: string): Promise<{ id: string }> {
  const res = await fetch(
    `${control}/seed?workspace=${encodeURIComponent(workspace)}&title=${encodeURIComponent(title)}`,
    { method: "POST" },
  );
  expect(res.ok).toBe(true);
  return (await res.json()) as { id: string };
}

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

test("without the token link the shell asks for it and calls nothing", async ({ page }) => {
  const api: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/")) api.push(r.url());
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "DeskOS" })).toBeVisible();
  await expect(page.getByText("needs the link the daemon printed")).toBeVisible();
  expect(api).toEqual([]);
});

test("the token leaves the address bar and the dashboard shows the workspace's panels", async ({
  page,
}) => {
  const violations = await open(page);
  expect(page.url()).not.toContain(token);
  expect(page.url()).not.toContain("token=");
  const beds = page.getByRole("article", { name: "Garden beds" });
  await expect(beds).toContainText("North bed needs water.");
  await expect(page.getByRole("article", { name: "Weather" })).toContainText(
    "not available in this build",
  );
  // Reload keeps working from sessionStorage.
  await page.reload();
  await expect(page.getByRole("article", { name: "Garden beds" })).toBeVisible();
  expect(violations).toEqual([]);
});

test("switching workspaces changes what is shown, with no leakage", async ({ page }) => {
  await seed("work", "Share the harvest list");
  await open(page);
  const switcher = page.getByRole("combobox", { name: "Workspace" });
  await expect(page.getByRole("article", { name: "Garden beds" })).toBeVisible();
  await switcher.selectOption({ label: "Home projects" });
  await expect(page.getByRole("article", { name: "Garden beds" })).toHaveCount(0);
  await page.getByRole("button", { name: /^Approvals/ }).click();
  await expect(page.getByText("Nothing waiting for approval.")).toBeVisible();
  await expect(page.getByText("Share the harvest list")).toHaveCount(0);
  await switcher.selectOption({ label: "Day job" });
  await expect(page.getByText("Share the harvest list").first()).toBeVisible();
});

test("approve and reject from the inbox, and see both in the audit log", async ({ page }) => {
  const first = await seed("work", "Post the watering rota");
  const second = await seed("work", "Send the seed order");
  await open(page);
  await page.getByRole("button", { name: /^Approvals/ }).click();
  const a = page.locator(`[data-pending-id="${first.id}"]`);
  const b = page.locator(`[data-pending-id="${second.id}"]`);
  await expect(a).toContainText("note.share");
  await a.getByText("Exactly what will run").click();
  await expect(a).toContainText("Tomatoes are in");
  await a.getByLabel("Note (optional)").fill("looks right");
  await a.getByRole("button", { name: "Approve" }).click();
  await expect(a).toHaveCount(0);
  await b.getByRole("button", { name: "Reject" }).click();
  await expect(b).toHaveCount(0);

  await page.getByRole("button", { name: "Audit log", exact: true }).click();
  await page.getByLabel("Filter by action").fill("approval.*");
  await expect(page.locator('tr[data-action="approval.approved"]').first()).toBeVisible();
  await expect(page.locator('tr[data-action="approval.rejected"]').first()).toBeVisible();
});

test("a reply that may not have gone through is shown until dismissed", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /^Approvals/ }).click();
  const late = page.locator('[data-unsent-id="late-reply"]');
  await expect(late).toContainText("Saturday works.");
  await expect(late).toContainText("This may have been sent.");
  await late.getByRole("button", { name: "Dismiss" }).click();
  await expect(late).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: /^Approvals/ }).click();
  await expect(page.getByRole("heading", { name: "Approvals" })).toBeVisible();
  await expect(late).toHaveCount(0);
});

test("a new request appears live, without a reload", async ({ page }) => {
  await open(page);
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^Approvals/ }).click();
  const created = await seed("work", "Water the north bed");
  await expect(page.locator(`[data-pending-id="${created.id}"]`)).toBeVisible();
});

test("the command palette navigates and switches theme", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Control+k");
  const search = page.getByRole("textbox", { name: "Search commands" });
  await expect(search).toBeFocused();
  await search.fill("audit");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "Audit log" })).toBeVisible();
  await page.keyboard.press("Control+k");
  await search.fill("theme dark");
  await page.keyboard.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.keyboard.press("Control+k");
  await search.fill("zzzz");
  // Nothing matches, so the only choice is to ask it (SPEC 6).
  await expect(page.getByRole("list", { name: "Commands" }).getByRole("button")).toHaveText([
    "Ask: zzzz",
  ]);
  await page.keyboard.press("Escape");
  await expect(search).toHaveCount(0);
});

test("the kill switch pauses and resumes automation", async ({ page }) => {
  await open(page);
  // The sidebar holds the views, the chats, and the controls.
  const views = page.getByRole("navigation", { name: "Views" });
  // Counts sit beside the names, so match the start.
  await expect(views.getByRole("button")).toHaveText([
    /^Home$/,
    /^Triage/,
    /^Work items$/,
    /^Jobs/,
    /^Approvals/,
    /^Modes$/,
    /^Pastes$/,
    /^Connectors/,
    /^Audit log$/,
  ]);
  await page.getByRole("button", { name: "Pause automation" }).click();
  const paused = page.getByRole("status").filter({ hasText: "Automation is paused" });
  await expect(paused).toBeVisible();
  await page.getByRole("button", { name: "Resume automation" }).click();
  await expect(paused).toHaveCount(0);
});
