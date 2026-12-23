import { expect, type Page, test } from "@playwright/test";

const token = process.env.DESKOS_E2E_TOKEN as string;

async function open(page: Page, workspace: string): Promise<string[]> {
  const violations: string[] = [];
  page.on("console", (msg) => {
    if (/Content Security Policy|Refused to/i.test(msg.text())) violations.push(msg.text());
  });
  await page.goto(`/#token=${token}`);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: workspace });
  await page
    .getByRole("navigation", { name: "Views" })
    .getByRole("button", { name: "Connectors" })
    .click();
  return violations;
}

const view = (page: Page) => page.getByRole("region", { name: "Connectors", exact: true });

test("a connected source shows what came in, and syncs when asked", async ({ page }) => {
  const violations = await open(page, "Home projects");
  const row = view(page).getByRole("listitem");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("GitHub");
  await expect(row).toContainText("Up to date");
  await expect(row).toContainText("1 item kept.");
  await expect(row).toContainText("Can send, each time only after you approve it.");

  const asked = page.waitForResponse((r) => r.url().endsWith("/connectors/gh/sync"));
  await row.getByRole("button", { name: "Sync now" }).click();
  expect((await asked).status()).toBe(202);
  await expect(row).toContainText("Last synced just now.");
  await expect(row).toContainText("Up to date");
  await expect(row).toContainText("1 item kept.");
  expect(violations).toEqual([]);
});

test("one that is not connected is connected and disconnected in place", async ({ page }) => {
  const violations = await open(page, "Day job");
  const row = view(page).getByRole("listitem").filter({ hasText: "work-gh" });
  await expect(row).toContainText("Not connected");
  await expect(view(page).getByRole("listitem")).toHaveCount(3);
  const missing = page.getByRole("navigation", { name: "Views" }).getByText("1 not connected");
  await expect(missing).toBeAttached();
  const field = row.getByLabel("Token", { exact: true });
  const disconnect = row.getByRole("button", { name: "Disconnect: GitHub (work-gh)" });
  await expect(field).toHaveAttribute("type", "password");
  await expect(disconnect).toHaveCount(0);

  // A refused one is stored, and the field does not keep it.
  await field.fill("this-one-is-refused");
  await row.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(row).toContainText("Saved, but it does not work yet");
  await expect(row).toContainText("Not connected");
  await expect(field).toHaveValue("");
  await expect(disconnect).toBeVisible();

  await field.fill("a-good-one");
  await field.press("Enter");
  await expect(row).toContainText("Connected.");
  await expect(row).toContainText("Up to date");
  await expect(row).toContainText("1 item kept.");
  await expect(field).toHaveCount(0);
  await expect(missing).toHaveCount(0);

  await row.getByRole("button", { name: "Replace token: GitHub (work-gh)" }).click();
  await expect(field).toBeVisible();
  await row.getByRole("button", { name: "Cancel" }).click();

  await disconnect.click();
  await expect(row).toContainText("Delete the stored token and the 1 item kept from it?");
  await row.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(row).toContainText("Disconnected.");
  await expect(row).toContainText("Not connected");
  await expect(row).not.toContainText("item kept");
  await expect(field).toBeVisible();
  await expect(missing).toBeAttached();
  expect(violations).toEqual([]);
});

test("the audit log leaves regular syncs out until they are asked for", async ({ page }) => {
  await open(page, "Home projects");
  await expect(view(page).getByRole("listitem")).toContainText("Up to date");
  await page.getByRole("button", { name: "Audit log", exact: true }).click();
  const log = page.getByRole("region", { name: "Audit log" });
  await expect(log.locator('[data-action="connector.token_set"]')).toHaveCount(1);
  await expect(log.locator('[data-action="connector.read"]')).toHaveCount(0);
  await log.getByLabel("Filter by action").fill("connector.read");
  await expect(log.locator('[data-action="connector.read"]').first()).toBeVisible();
});
