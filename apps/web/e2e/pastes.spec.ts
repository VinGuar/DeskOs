import { expect, type Page, test } from "@playwright/test";

const token = process.env.DESKOS_E2E_TOKEN as string;

async function open(page: Page, workspace: string): Promise<string[]> {
  const violations: string[] = [];
  page.on("console", (msg) => {
    if (/Content Security Policy|Refused to/i.test(msg.text())) violations.push(msg.text());
  });
  await page.goto(`/#token=${token}`);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: workspace });
  return violations;
}

const nav = (page: Page) =>
  page.getByRole("navigation", { name: "Views" }).getByRole("button", { name: "Pastes" });
const view = (page: Page) => page.getByRole("region", { name: "Pastes", exact: true });

test("pasted chat is kept, shown as plain text, and deleted after a confirm", async ({ page }) => {
  const violations = await open(page, "Day job");
  await nav(page).click();
  const pastes = view(page);
  await expect(pastes.getByText("Nothing pasted here yet.")).toBeVisible();
  const save = pastes.getByRole("button", { name: "Save paste" });
  await expect(save).toBeDisabled();

  const text = "**Frost** tonight <img src=x onerror=alert(1)>";
  await pastes.getByLabel("Chat text").fill(text);
  await pastes.getByLabel("From").fill("Sam");
  await pastes.getByLabel("Channel or group").fill("garden-club");
  await pastes.getByLabel("Sent").fill("2026-03-04T05:06");

  // A look at another view does not lose the draft.
  await page.getByRole("button", { name: "Audit log", exact: true }).click();
  await nav(page).click();
  await expect(pastes.getByLabel("Chat text")).toHaveValue(text);

  await save.click();
  await expect(pastes.getByRole("status")).toHaveText("Saved.");
  await expect(pastes.getByLabel("Chat text")).toHaveValue("");
  const row = pastes.getByRole("listitem");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(text);
  await expect(row).toContainText("Sam in garden-club");
  await expect(row.locator("img")).toHaveCount(0);

  // The same again is one paste.
  await pastes.getByLabel("Chat text").fill(text);
  await pastes.getByLabel("From").fill("Sam");
  await pastes.getByLabel("Channel or group").fill("garden-club");
  await pastes.getByLabel("Sent").fill("2026-03-04T05:06");
  await save.click();
  await expect(pastes.getByRole("status")).toContainText("You pasted this before");
  await expect(row).toHaveCount(1);

  await page.reload();
  await nav(page).click();
  await expect(row).toHaveCount(1);
  await row.getByRole("button", { name: /^Delete paste/ }).click();
  await row.getByRole("button", { name: "Cancel" }).click();
  await expect(row).toHaveCount(1);
  await row.getByRole("button", { name: /^Delete paste/ }).click();
  await row.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(pastes.getByText("Nothing pasted here yet.")).toBeVisible();
  expect(violations).toEqual([]);
});

test("email goes to its own place, and a refused paste stays to be fixed", async ({ page }) => {
  await open(page, "Day job");
  await nav(page).click();
  const pastes = view(page);
  await pastes.getByLabel("Paste into").selectOption("old-mail");
  await pastes.getByLabel("Email text").fill("The seeds are here.");
  await pastes.getByLabel("From").fill("Sam");
  const save = pastes.getByRole("button", { name: "Save paste" });
  await save.click();
  await expect(pastes.getByRole("alert")).toContainText("from must be an email address");
  await expect(pastes.getByLabel("Email text")).toHaveValue("The seeds are here.");

  // With its headers it needs no other fields.
  await pastes.getByLabel("From").fill("");
  await pastes
    .getByLabel("Email text")
    .fill("From: Sam <sam@example.com>\nSubject: Seeds\n\nThe seeds are here.");
  await save.click();
  const row = pastes.getByRole("listitem");
  await expect(row).toContainText("Seeds");
  await expect(row).toContainText("Sam <sam@example.com>");

  // The other place does not have it.
  await pastes.getByLabel("Paste into").selectOption("team-chat");
  await expect(pastes.getByText("Nothing pasted here yet.")).toBeVisible();
});

test("without a place to paste, only the palette leads there, and it says what to add", async ({
  page,
}) => {
  await open(page, "Home projects");
  await expect(nav(page)).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await page.keyboard.type("paste");
  await page.keyboard.press("Enter");
  await expect(view(page)).toContainText("No place for pastes yet");
  await expect(view(page)).toContainText('"provider": "paste"');
});
