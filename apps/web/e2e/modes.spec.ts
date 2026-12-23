import { expect, type Page, test } from "@playwright/test";

/**
 * Modes (F2, M3-T06) against a real daemon on a fake desk: two screens and
 * three open windows (`harness.ts`). The control server presses hotkeys,
 * reports what the desk was asked to do, and turns window placement off.
 */

const port = Number(process.env.DESKOS_E2E_PORT);
const token = process.env.DESKOS_E2E_TOKEN as string;
const control = `http://127.0.0.1:${port + 1}`;

interface DeskCall {
  op: string;
  modeId?: string;
  monitorId?: string;
  target?: string;
}

async function deskState(): Promise<{ calls: DeskCall[]; hotkeys: string[] }> {
  const res = await fetch(`${control}/desk`);
  expect(res.ok).toBe(true);
  return (await res.json()) as { calls: DeskCall[]; hotkeys: string[] };
}

async function setPlacement(on: boolean): Promise<void> {
  const res = await fetch(`${control}/desk?place=${on ? "1" : "0"}`, { method: "POST" });
  expect(res.ok).toBe(true);
}

async function pressHotkey(combo: string): Promise<boolean> {
  const res = await fetch(`${control}/press?combo=${encodeURIComponent(combo)}`, {
    method: "POST",
  });
  expect(res.ok).toBe(true);
  return ((await res.json()) as { pressed: boolean }).pressed;
}

const nav = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Views" }).getByRole("button", { name, exact: true });

/** Opens the Day job workspace's Modes view and fails the test on any CSP violation. */
async function open(page: Page): Promise<string[]> {
  const violations: string[] = [];
  page.on("console", (msg) => {
    if (/Content Security Policy|Refused to/i.test(msg.text())) violations.push(msg.text());
  });
  await page.goto(`/#token=${token}`);
  const switcher = page.getByRole("combobox", { name: "Workspace" });
  await expect(switcher).toBeVisible();
  await switcher.selectOption({ label: "Day job" });
  await nav(page, "Modes").click();
  await expect(page.getByRole("region", { name: "Modes" })).toBeVisible();
  return violations;
}

const row = (page: Page, name: string) => page.getByRole("listitem", { name, exact: true });

test("a mode from config is listed read only, with its hotkey bound", async ({ page }) => {
  const violations = await open(page);
  const garden = row(page, "Garden desk");
  await expect(garden).toContainText("From config.json");
  await expect(garden).toContainText("2 windows on 2 screens");
  await expect(garden).toContainText("Ctrl+Alt+G");
  await expect(garden.getByRole("button", { name: "Copy Garden desk" })).toBeVisible();
  await expect(garden.getByRole("button", { name: "Edit Garden desk" })).toHaveCount(0);
  await expect(garden.getByRole("button", { name: "Delete Garden desk" })).toHaveCount(0);
  expect((await deskState()).hotkeys).toContain("Ctrl+Alt+G");
  expect(violations).toEqual([]);
});

test("make a mode with a hotkey, then open it by click, hotkey, and palette (F2 AC1)", async ({
  page,
}) => {
  const violations = await open(page);
  await page.getByRole("button", { name: "New mode" }).click();
  const editor = page.getByRole("region", { name: "New mode" });
  await editor.getByRole("textbox", { name: "Name" }).fill("Writing");

  // The recorder takes any combo, the shell's own shortcuts included.
  const hotkey = editor.getByRole("button", { name: /^Hotkey/ });
  await expect(hotkey).toHaveText("None");
  await hotkey.click();
  await expect(hotkey).toHaveText("Press the keys…");
  await page.keyboard.press("Control+KeyK");
  await expect(page.getByRole("dialog", { name: "Command palette" })).toHaveCount(0);
  await expect(hotkey).toHaveText("Ctrl+K");
  // Shift alone would take over typing; the recorder keeps listening.
  await hotkey.click();
  await page.keyboard.press("Shift+KeyW");
  await expect(editor.getByRole("alert")).toContainText(
    "Shift alone would take over normal typing",
  );
  await page.keyboard.press("Control+Alt+KeyW");
  await expect(hotkey).toHaveText("Ctrl+Alt+W");
  await expect(editor.getByRole("alert")).toHaveCount(0);

  const first = editor.getByRole("listitem", { name: "Place 1" });
  await first.getByRole("combobox", { name: "Position" }).selectOption({ label: "Left half" });
  await first.getByRole("textbox", { name: "App" }).fill("Editor");
  await first.getByRole("textbox", { name: "File to open" }).fill("/home/me/draft.md");
  await editor.getByRole("button", { name: "Add a place" }).click();
  const second = editor.getByRole("listitem", { name: "Place 2" });
  // The next place takes the other half.
  await expect(second.getByRole("combobox", { name: "Position" })).toHaveValue("right");
  await second.getByRole("combobox", { name: "Kind" }).selectOption({ label: "Web page" });
  await second.getByRole("textbox", { name: "Address" }).fill("example.com/style");
  await editor.getByRole("button", { name: "Save mode" }).click();
  await expect(editor.getByRole("alert")).toContainText("example.com/style is not a web address");
  await second.getByRole("textbox", { name: "Address" }).fill("https://example.com/style");
  await second.getByRole("combobox", { name: "Screen" }).selectOption("2");
  await editor.getByRole("button", { name: "Save mode" }).click();

  const writing = row(page, "Writing");
  await expect(writing).toContainText("2 windows on 2 screens");
  await expect(writing).toContainText("Ctrl+Alt+W");
  await expect(writing).toContainText("Editor: draft.md");
  await expect(writing).toContainText("example.com");
  expect((await deskState()).hotkeys).toContain("Ctrl+Alt+W");

  // By click: the desk gets exactly these opens, in order, and each is reported.
  const before = (await deskState()).calls.length;
  await writing.getByRole("button", { name: "Open Writing" }).click();
  const result = page.getByRole("status", { name: "Result" });
  await expect(result).toContainText("Writing: Opened 2 of 2.");
  await expect(result.getByRole("list", { name: "What opened" }).getByRole("listitem")).toHaveText([
    /Opened.*Editor: \/home\/me\/draft\.md.*Screen 1, left half/,
    /Opened.*example\.com.*Screen 2/,
  ]);
  const calls = (await deskState()).calls.slice(before).filter((c) => c.op !== "listMonitors");
  expect(calls).toEqual([
    { op: "openMode", modeId: "writing" },
    { op: "open", index: 0, monitorId: "m1", target: "app:Editor:/home/me/draft.md" },
    { op: "open", index: 1, monitorId: "m2", target: "url:https://example.com/style" },
  ]);

  // By hotkey, from another view: a bar says what happened.
  await nav(page, "Approvals").click();
  expect(await pressHotkey("Ctrl+Alt+W")).toBe(true);
  const banner = page.getByRole("status").filter({ hasText: "Writing, by hotkey: Opened 2 of 2." });
  await expect(banner).toBeVisible();
  await banner.getByRole("button", { name: "Details" }).click();
  await expect(page.getByRole("status", { name: "Result" })).toContainText(
    "Writing, by hotkey: Opened 2 of 2.",
  );

  // From the palette, anywhere.
  await nav(page, "Approvals").click();
  await expect(page.getByRole("status").filter({ hasText: "by hotkey" })).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await page.getByRole("textbox", { name: "Search commands" }).fill("Mode: Writ");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("status").filter({ hasText: "Writing: Opened 2 of 2." }),
  ).toBeVisible();
  expect(violations).toEqual([]);
});

test("edit, copy, capture the current layout, and delete", async ({ page }) => {
  const violations = await open(page);

  // Renaming keeps the mode's id, so its hotkey still opens it.
  await row(page, "Writing").getByRole("button", { name: "Edit Writing" }).click();
  const editor = page.getByRole("region", { name: "Edit mode" });
  await expect(editor.getByRole("textbox", { name: "Name" })).toHaveValue("Writing");
  await editor.getByRole("textbox", { name: "Name" }).fill("Deep writing");
  await editor.getByRole("button", { name: "Save mode" }).click();
  await expect(row(page, "Deep writing")).toContainText("Ctrl+Alt+W");
  await expect(row(page, "Writing")).toHaveCount(0);
  expect(await pressHotkey("Ctrl+Alt+W")).toBe(true);
  await expect(page.getByRole("status", { name: "Result" })).toContainText(
    "Deep writing, by hotkey: Opened 2 of 2.",
  );

  // A config mode is copied, never changed here; its hotkey stays with it.
  await page.getByRole("button", { name: "Copy Garden desk" }).click();
  const copy = page.getByRole("region", { name: "New mode" });
  await expect(copy.getByRole("textbox", { name: "Name" })).toHaveValue("Garden desk copy");
  const hotkey = copy.getByRole("button", { name: /^Hotkey/ });
  await expect(hotkey).toHaveText("None");
  await hotkey.click();
  await page.keyboard.press("Control+Alt+KeyG");
  await copy.getByRole("button", { name: "Save mode" }).click();
  await expect(copy.getByRole("alert")).toContainText("Ctrl+Alt+G already opens Garden desk.");
  await copy.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(hotkey).toHaveText("None");
  await copy.getByRole("button", { name: "Save mode" }).click();
  await expect(row(page, "Garden desk copy")).toContainText("2 windows on 2 screens");

  // Save current layout: the open windows become a draft to check and name.
  await page.getByRole("button", { name: "Save current layout" }).click();
  const captured = page.getByRole("region", { name: "New mode from this desk" });
  await expect(captured).toContainText("Read 3 windows from this desk.");
  await expect(captured.getByRole("textbox", { name: "App" })).toHaveValue("Editor");
  await expect(captured.getByRole("textbox", { name: "File to open" })).toHaveValue(
    "/home/me/notes.md",
  );
  await expect(captured.getByRole("textbox", { name: "Address" })).toHaveValue(
    "https://example.com/docs",
  );
  await expect(captured.getByRole("textbox", { name: "Folder" })).toHaveValue("/home/me/garden");
  await captured.getByRole("button", { name: "Save mode" }).click();
  await expect(captured.getByRole("alert")).toContainText("Give the mode a name.");
  await captured.getByRole("textbox", { name: "Name" }).fill("Captured desk");
  await captured.getByRole("button", { name: "Save mode" }).click();
  const saved = row(page, "Captured desk");
  await expect(saved).toContainText("3 windows on 2 screens");

  // Delete asks once more.
  await saved.getByRole("button", { name: "Delete Captured desk" }).click();
  await expect(saved).toContainText("Delete this mode?");
  await saved.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(row(page, "Captured desk")).toHaveCount(0);
  await row(page, "Garden desk copy")
    .getByRole("button", { name: "Delete Garden desk copy" })
    .click();
  await row(page, "Garden desk copy").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(row(page, "Garden desk copy")).toHaveCount(0);
  expect(violations).toEqual([]);
});

test("a desk that cannot place windows says so instead of failing (F2 AC3)", async ({ page }) => {
  await setPlacement(false);
  try {
    const violations = await open(page);
    await expect(
      page.getByRole("note").filter({ hasText: "cannot open and place windows" }),
    ).toBeVisible();
    await row(page, "Garden desk").getByRole("button", { name: "Open Garden desk" }).click();
    await expect(page.getByRole("status", { name: "Result" })).toContainText(
      "Garden desk: Not supported on this OS: opening and placing windows.",
    );
    expect(violations).toEqual([]);
  } finally {
    await setPlacement(true);
  }
});
