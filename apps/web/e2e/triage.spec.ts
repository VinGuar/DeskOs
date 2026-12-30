import { expect, type Page, test } from "@playwright/test";

/** What waits on the owner (F4), out of pasted chat. */

const token = process.env.DESKOS_E2E_TOKEN as string;
const views = (page: Page) => page.getByRole("navigation", { name: "Views" });

test("the triage list tells what waits, why, and where from, and follows along", async ({
  page,
}) => {
  const violations: string[] = [];
  page.on("console", (msg) => {
    if (/Content Security Policy|Refused to/i.test(msg.text())) violations.push(msg.text());
  });
  await page.goto(`/#token=${token}`);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Front desk" });
  await views(page).getByRole("button", { name: "Triage", exact: true }).click();

  const triage = page.getByRole("region", { name: "Triage", exact: true });
  const reply = triage.getByRole("region", { name: "Needs a reply" });
  const hose = reply.getByRole("listitem").filter({ hasText: "Can you fix it by tomorrow?" });
  await expect(hose.first()).toBeVisible({ timeout: 20_000 });
  await expect(hose.first()).toContainText("Kim");
  await expect(hose.first()).toContainText("Due ");
  await expect(hose.first().getByRole("list", { name: "Why it is here" })).toContainText(
    "Asks a question",
  );
  const fyi = triage.getByRole("region", { name: "For your information" });
  await expect(fyi).toContainText("Asks nothing");

  // A source opens as plain text, and Back leads here again.
  await hose
    .first()
    .getByRole("list", { name: "Sources" })
    .getByRole("button", { name: /^Open / })
    .click();
  const source = page.getByRole("region", { name: "Source" });
  await expect(source).toContainText("The <b>hose</b> leaks.");
  await source.getByRole("button", { name: "Back" }).click();
  await expect(reply).toBeVisible();

  // Something new shows up without a reload.
  const text = `Shall we order seeds, take ${Date.now()}?`;
  await views(page).getByRole("button", { name: "Pastes" }).click();
  await page.getByLabel("Chat text").fill(text);
  await page.getByRole("button", { name: "Save paste" }).click();
  await expect(page.getByRole("status")).toHaveText("Saved.");
  await page.keyboard.press("Control+k");
  await page.keyboard.type("go to triage");
  await page.keyboard.press("Enter");
  await expect(reply).toContainText(text, { timeout: 20_000 });
  expect(violations).toEqual([]);
});
