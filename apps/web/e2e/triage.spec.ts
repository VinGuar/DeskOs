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

test("the keyboard moves through the list, opens an item, and puts it elsewhere", async ({
  page,
}) => {
  await page.goto(`/#token=${token}`);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Front desk" });
  // One of its own, so that the other test's items may stand anywhere.
  const text = `Shall we paint the fence, take ${Date.now()}?`;
  await views(page).getByRole("button", { name: "Pastes" }).click();
  await page.getByLabel("Chat text").fill(text);
  await page.getByRole("button", { name: "Save paste" }).click();
  await expect(page.getByRole("status")).toHaveText("Saved.");
  await views(page).getByRole("button", { name: "Triage", exact: true }).click();

  const triage = page.getByRole("region", { name: "Triage", exact: true });
  const inGroup = (name: string) =>
    triage.getByRole("region", { name }).locator("li.dk-triage-item").filter({ hasText: text });
  const selected = triage.locator('li[aria-current="true"]');
  await expect(inGroup("Needs a reply")).toBeVisible({ timeout: 20_000 });
  await expect(selected).toHaveCount(0);

  // Down until it is reached, then past it and back up.
  await page.keyboard.press("j");
  await expect(selected).toHaveCount(1);
  const all = await triage.locator("li.dk-triage-item").count();
  for (let i = 0; i < all && !(await selected.innerText()).includes(text); i += 1) {
    await page.keyboard.press("ArrowDown");
  }
  await expect(selected).toContainText(text);
  await page.keyboard.press("k");
  await page.keyboard.press("j");
  await expect(selected).toContainText(text);

  // Enter opens it, and Back finds it selected again.
  await page.keyboard.press("Enter");
  const source = page.getByRole("region", { name: "Source" });
  await expect(source).toContainText(text);
  await source.getByRole("button", { name: "Back" }).click();
  await expect(selected).toContainText(text);

  // A digit typed into a field, or with the palette open, moves nothing.
  await page.keyboard.press("Control+k");
  await page.keyboard.type("5");
  await page.keyboard.press("Escape");
  await expect(inGroup("Needs a reply")).toBeVisible();

  await page.keyboard.press("5");
  await expect(inGroup("Noise")).toHaveAttribute("aria-current", "true");
  await expect(triage.getByRole("status")).toHaveText('Moved to "Noise".');
  await expect(inGroup("Noise")).toContainText('You put it here, the rules say "Needs a reply"');
  await page.keyboard.press("0");
  await expect(inGroup("Needs a reply")).toHaveAttribute("aria-current", "true");
  await expect(triage.getByRole("status")).toHaveText('Back to "Needs a reply".');

  // The same with the mouse.
  await inGroup("Needs a reply").getByRole("button", { name: "Can wait" }).click();
  await expect(inGroup("Can wait")).toHaveAttribute("aria-current", "true");
  await inGroup("Can wait").getByRole("button", { name: "Back to the rules" }).click();
  await expect(inGroup("Needs a reply")).toBeVisible();
});

/** Pastes a message of the test's own and selects it in the list. */
async function pasteAndSelect(page: Page, text: string) {
  await page.goto(`/#token=${token}`);
  await page.getByRole("combobox", { name: "Workspace" }).selectOption({ label: "Front desk" });
  await views(page).getByRole("button", { name: "Pastes" }).click();
  await page.getByLabel("Chat text").fill(text);
  await page.getByRole("button", { name: "Save paste" }).click();
  await expect(page.getByRole("status")).toHaveText("Saved.");
  await views(page).getByRole("button", { name: "Triage", exact: true }).click();
  const triage = page.getByRole("region", { name: "Triage", exact: true });
  const mine = triage.locator("li.dk-triage-item").filter({ hasText: text });
  await expect(mine).toBeVisible({ timeout: 20_000 });
  await mine.getByRole("list", { name: "Why it is here" }).click();
  await expect(mine).toHaveAttribute("aria-current", "true");
  return { mine, suggestion: mine.getByRole("region", { name: "AI suggestion" }) };
}

test("a suggestion is written when asked for by key, and leads to its message", async ({
  page,
}) => {
  const text = `Shall we clear the shed, take ${Date.now()}?`;
  const { mine, suggestion } = await pasteAndSelect(page, text);
  await expect(suggestion.getByRole("button", { name: "Suggest" })).toBeEnabled();
  await expect(suggestion).not.toContainText("Written by AI");
  await page.keyboard.press("s");
  await expect(suggestion).toContainText("Written by AI (fake-model)");
  await expect(suggestion).toContainText("Somebody asks about the shed.");
  // Nobody can be answered through a paste, so no reply is asked for.
  await expect(suggestion).not.toContainText("[your answer]");
  await suggestion.getByRole("button", { name: /^Open / }).click();
  const source = page.getByRole("region", { name: "Source" });
  await expect(source).toContainText(text);
  await source.getByRole("button", { name: "Back" }).click();
  // Still selected, with what was written.
  await expect(mine).toHaveAttribute("aria-current", "true");
  await expect(suggestion).toContainText("Somebody asks about the shed.");
  await expect(suggestion.getByRole("button", { name: "Suggest again" })).toBeEnabled();
});

test("a suggestion can be stopped", async ({ page }) => {
  const { suggestion } = await pasteAndSelect(page, `Can you look, no hurry, take ${Date.now()}?`);
  await suggestion.getByRole("button", { name: "Suggest" }).click();
  await expect(suggestion.getByRole("status")).toContainText("Writing a suggestion");
  await suggestion.getByRole("button", { name: "Stop" }).click();
  await expect(suggestion.getByRole("button", { name: "Suggest" })).toBeEnabled();
  await expect(suggestion).not.toContainText("Written by AI");
  await expect(suggestion.getByRole("status")).toHaveCount(0);
});
