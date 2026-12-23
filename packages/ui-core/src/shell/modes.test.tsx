import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type ActivationView,
  DaemonClient,
  DaemonError,
  type DeskView,
  type ModeEntryView,
} from "../api/client.ts";
import { createDefaultPanelRegistry } from "../index.ts";
import { App } from "./App.tsx";
import {
  activationTone,
  capturedText,
  comboFromKey,
  comboLabel,
  type DraftOpen,
  deskosViews,
  draftFromMode,
  draftProblems,
  emptyDraft,
  entryFromOpen,
  hotkeyNote,
  type KeyPress,
  keyFromCode,
  ModeBanner,
  ModeEditor,
  ModesView,
  modeErrorText,
  modeFromDraft,
  modeName,
  modeSummary,
  nextPlace,
  normalizeCombo,
  noticeText,
  openFromEntry,
  openLabel,
  slugify,
  uniqueId,
  ZONE_CHOICES,
  zoneFractions,
  zoneText,
} from "./modes.tsx";

const desk = (caps: Record<string, boolean> = {}, platform = "windows"): DeskView => ({
  platform,
  capabilities: {
    hotkeys: true,
    windowLayout: true,
    virtualDesktops: true,
    monitors: true,
    notifications: true,
    focusWindow: true,
    windowList: true,
    ...caps,
  },
});

const writing: ModeEntryView = {
  mode: {
    id: "writing",
    name: "Writing",
    hotkey: "Ctrl+Alt+W",
    layout: [
      { monitor: 1, zone: "left", open: [{ app: "Editor", path: "~/notes/draft.md" }] },
      { monitor: 1, zone: "right", open: [{ url: "https://example.com/style" }] },
      {
        monitor: 2,
        zone: "full",
        open: [{ folder: "~/notes" }, { terminal: "~/notes" }, { deskos: "jobs" }],
      },
    ],
  },
  source: "saved",
  hotkey: { status: "bound" },
};

const garden: ModeEntryView = {
  mode: {
    id: "garden",
    hotkey: "ctrl+alt+g",
    layout: [
      {
        monitor: 1,
        zone: { x: 0.1, y: 0, width: 0.5, height: 1 },
        open: [{ kind: "app", app: "Planner" }],
      },
    ],
  },
  source: "config",
  hotkey: { status: "conflict", message: "Ctrl+Alt+G already opens home/garden" },
};

const partial: ActivationView = {
  modeId: "writing",
  status: "partial",
  message: "Opened 1 of 2. 1 not supported on this OS.",
  notes: ["Layout screen 2 opens on desktop 2 of screen 1."],
  items: [
    { entry: 0, monitor: 1, zone: "left", target: "Editor: ~/notes/draft.md", status: "opened" },
    {
      entry: 1,
      monitor: 2,
      zone: "full",
      target: "https://example.com/style",
      status: "unsupported",
      message: "virtual desktops are not supported",
    },
  ],
};

const noop = () => {};
const nameOf = (id: string) => (id === "writing" ? "Writing" : id);

function list(props: Partial<Parameters<typeof ModesView>[0]> = {}): string {
  return renderToString(
    <ModesView
      modes={[writing, garden]}
      desk={desk()}
      views={deskosViews("Agent runs")}
      error={null}
      notice={null}
      busy={null}
      nameOf={nameOf}
      onActivate={noop}
      onNew={noop}
      onCapture={noop}
      onEdit={noop}
      onCopy={noop}
      onDelete={noop}
      onDismiss={noop}
      {...props}
    />,
  );
}

const press = (code: string, mods: Partial<KeyPress> = {}): KeyPress => ({
  code,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...mods,
});

describe("zones", () => {
  it("offers every zone the daemon knows, with words", () => {
    expect(ZONE_CHOICES.map((z) => z.id)).toEqual([
      "full",
      "left",
      "right",
      "top",
      "bottom",
      "top-left",
      "top-right",
      "bottom-left",
      "bottom-right",
      "left-third",
      "center-third",
      "right-third",
      "left-two-thirds",
      "right-two-thirds",
    ]);
    expect(zoneText("left-two-thirds")).toBe("Left two thirds");
    expect(zoneText("custom")).toBe("Custom area");
    expect(zoneText({ x: 0, y: 0, width: 0.5, height: 0.5 })).toBe("Custom area");
  });

  it("gives each zone its fractions", () => {
    expect(zoneFractions("full")).toEqual([0, 0, 1, 1]);
    expect(zoneFractions("bottom-right")).toEqual([0.5, 0.5, 1, 1]);
    expect(zoneFractions({ x: 0.1, y: 0.2, width: 0.5, height: 0.3 })).toEqual([
      0.1, 0.2, 0.6, 0.5,
    ]);
    expect(zoneFractions("nowhere")).toEqual([0, 0, 1, 1]);
  });
});

describe("open lines", () => {
  const cases: [Record<string, unknown>, DraftOpen, Record<string, string>][] = [
    [{ app: "Editor" }, { kind: "app", value: "Editor", file: "" }, { app: "Editor" }],
    [
      { app: "Editor", path: "~/a.md" },
      { kind: "app", value: "Editor", file: "~/a.md" },
      { app: "Editor", path: "~/a.md" },
    ],
    [
      { kind: "app", app: "Editor", path: "~/a.md" },
      { kind: "app", value: "Editor", file: "~/a.md" },
      { app: "Editor", path: "~/a.md" },
    ],
    [
      { url: "https://x.test/a" },
      { kind: "url", value: "https://x.test/a", file: "" },
      { url: "https://x.test/a" },
    ],
    [
      { kind: "url", url: "https://x.test/a" },
      { kind: "url", value: "https://x.test/a", file: "" },
      { url: "https://x.test/a" },
    ],
    [{ folder: "~/n" }, { kind: "folder", value: "~/n", file: "" }, { folder: "~/n" }],
    [
      { kind: "folder", path: "~/n" },
      { kind: "folder", value: "~/n", file: "" },
      { folder: "~/n" },
    ],
    [{ terminal: "~/n" }, { kind: "terminal", value: "~/n", file: "" }, { terminal: "~/n" }],
    [
      { app: "terminal", cwd: "~/n" },
      { kind: "terminal", value: "~/n", file: "" },
      { terminal: "~/n" },
    ],
    [
      { kind: "terminal", cwd: "~/n" },
      { kind: "terminal", value: "~/n", file: "" },
      { terminal: "~/n" },
    ],
    [{ deskos: "jobs" }, { kind: "deskos", value: "jobs", file: "" }, { deskos: "jobs" }],
    [
      { kind: "deskos", view: "jobs" },
      { kind: "deskos", value: "jobs", file: "" },
      { deskos: "jobs" },
    ],
  ];

  it("reads every form the daemon accepts and writes the short form back", () => {
    for (const [entry, line, short] of cases) {
      expect(openFromEntry(entry)).toEqual(line);
      expect(entryFromOpen(line)).toEqual(short);
    }
  });

  it("trims what it sends and drops an empty file", () => {
    expect(entryFromOpen({ kind: "app", value: " Editor ", file: "  " })).toEqual({
      app: "Editor",
    });
    expect(entryFromOpen({ kind: "url", value: " https://x.test ", file: "" })).toEqual({
      url: "https://x.test",
    });
  });

  it("names each line briefly", () => {
    expect(openLabel({ kind: "app", value: "Editor", file: "~/notes/a.md" })).toBe("Editor: a.md");
    expect(openLabel({ kind: "app", value: "Editor", file: "" })).toBe("Editor");
    expect(openLabel({ kind: "url", value: "https://docs.example.com/x?y=1", file: "" })).toBe(
      "docs.example.com",
    );
    expect(openLabel({ kind: "url", value: "not a url", file: "" })).toBe("not a url");
    expect(openLabel({ kind: "folder", value: "~/notes/", file: "" })).toBe("notes");
    expect(openLabel({ kind: "folder", value: "C:\\Users\\me\\notes", file: "" })).toBe("notes");
    expect(openLabel({ kind: "terminal", value: "~/site", file: "" })).toBe("Terminal in site");
    expect(openLabel({ kind: "deskos", value: "jobs", file: "" })).toBe("DeskOS Jobs");
    expect(openLabel({ kind: "deskos", value: "jobs", file: "" }, deskosViews("Agent runs"))).toBe(
      "DeskOS Agent runs",
    );
  });

  it("lists the DeskOS views with this workspace's word for jobs", () => {
    expect(deskosViews("Agent runs").map((v) => v.label)).toEqual([
      "Home",
      "Agent runs",
      "Approvals",
      "Modes",
      "Audit log",
    ]);
  });
});

describe("hotkeys", () => {
  it("normalizes combos the way the daemon does", () => {
    expect(normalizeCombo("alt+ctrl+1")).toBe("Ctrl+Alt+1");
    expect(normalizeCombo("Cmd+Option+k")).toBe("Alt+Meta+K");
    expect(normalizeCombo(" ctrl + f12 ")).toBe("Ctrl+F12");
    expect(normalizeCombo("Control+Shift+pageup")).toBe("Ctrl+Shift+PageUp");
    expect(normalizeCombo("win+space")).toBe("Meta+Space");
    for (const bad of ["1", "Ctrl", "Ctrl+Ctrl+1", "Ctrl+A+B", "Ctrl+F25", "Ctrl+Plus", ""]) {
      expect(normalizeCombo(bad)).toBeNull();
    }
  });

  it("reads keys by position, not by the character they type", () => {
    expect(keyFromCode("KeyQ")).toBe("Q");
    expect(keyFromCode("Digit0")).toBe("0");
    expect(keyFromCode("Numpad7")).toBe("7");
    expect(keyFromCode("F24")).toBe("F24");
    expect(keyFromCode("F25")).toBeNull();
    expect(keyFromCode("ArrowUp")).toBe("Up");
    expect(keyFromCode("NumpadEnter")).toBe("Enter");
    expect(keyFromCode("Backquote")).toBeNull();
  });

  it("records a combo from a key press", () => {
    expect(comboFromKey(press("Digit1", { ctrlKey: true, altKey: true }))).toEqual({
      status: "ok",
      combo: "Ctrl+Alt+1",
    });
    expect(comboFromKey(press("KeyW", { metaKey: true, shiftKey: true }))).toEqual({
      status: "ok",
      combo: "Shift+Meta+W",
    });
    expect(
      comboFromKey(
        press("ArrowLeft", { ctrlKey: true, altKey: true, shiftKey: true, metaKey: true }),
      ),
    ).toEqual({ status: "ok", combo: "Ctrl+Alt+Shift+Meta+Left" });
    expect(comboFromKey(press("F5", { shiftKey: true }))).toEqual({
      status: "ok",
      combo: "Shift+F5",
    });
  });

  it("waits while only modifiers are down", () => {
    for (const code of ["ControlLeft", "AltRight", "ShiftLeft", "MetaLeft", "OSRight"]) {
      expect(comboFromKey(press(code, { ctrlKey: true }))).toEqual({ status: "waiting" });
    }
  });

  it("refuses combos that would take over normal typing", () => {
    expect(comboFromKey(press("KeyA")).status).toBe("invalid");
    expect(comboFromKey(press("F5")).status).toBe("invalid");
    expect(comboFromKey(press("KeyA", { shiftKey: true }))).toEqual({
      status: "invalid",
      message:
        "Shift alone would take over normal typing. Add Ctrl, Alt, or the Windows or Command key.",
    });
    expect(comboFromKey(press("Backquote", { ctrlKey: true })).status).toBe("invalid");
  });

  it("shows combos in this computer's words", () => {
    expect(comboLabel("Ctrl+Alt+Meta+1", "mac")).toBe("Control+Option+Cmd+1");
    expect(comboLabel("ctrl+meta+1", "windows")).toBe("Ctrl+Win+1");
    expect(comboLabel("Meta+1", "linux")).toBe("Super+1");
    expect(comboLabel("Meta+1", "fake")).toBe("Meta+1");
    expect(comboLabel("not a combo", "windows")).toBe("not a combo");
  });

  it("says why a hotkey is not working", () => {
    expect(hotkeyNote(null)).toBeNull();
    expect(hotkeyNote({ status: "bound" })).toBeNull();
    expect(hotkeyNote({ status: "unsupported", message: "x" })).toEqual({
      tone: "neutral",
      text: "Hotkeys are not supported on this OS yet",
    });
    expect(hotkeyNote({ status: "conflict", message: "Ctrl+Alt+1 already opens a" })).toEqual({
      tone: "attention",
      text: "Ctrl+Alt+1 already opens a",
    });
    expect(hotkeyNote({ status: "failed", message: "busy" })).toEqual({
      tone: "danger",
      text: "Hotkey not set: busy",
    });
  });
});

describe("drafts", () => {
  it("turns a mode into a draft and back without changing it", () => {
    const draft = draftFromMode(writing.mode, "writing");
    expect(draft.editing).toBe("writing");
    expect(draft.name).toBe("Writing");
    expect(draft.hotkey).toBe("Ctrl+Alt+W");
    expect(modeFromDraft(draft, "writing")).toEqual({
      id: "writing",
      name: "Writing",
      hotkey: "Ctrl+Alt+W",
      layout: writing.mode.layout,
    });
  });

  it("keeps a custom zone and writes the adapter form as the short form", () => {
    const draft = draftFromMode(garden.mode, null);
    expect(draft.name).toBe("garden");
    expect(draft.hotkey).toBe("Ctrl+Alt+G");
    expect(modeFromDraft({ ...draft, hotkey: "" }, "garden-copy")).toEqual({
      id: "garden-copy",
      name: "garden",
      layout: [
        { monitor: 1, zone: { x: 0.1, y: 0, width: 0.5, height: 1 }, open: [{ app: "Planner" }] },
      ],
    });
  });

  it("starts empty with one place on the main screen", () => {
    expect(emptyDraft()).toEqual({
      editing: null,
      name: "",
      hotkey: "",
      places: [{ monitor: 1, zone: "full", items: [{ kind: "app", value: "", file: "" }] }],
    });
  });

  it("puts the next place on the other side", () => {
    const blank = [{ kind: "app" as const, value: "", file: "" }];
    expect(nextPlace([])).toEqual({ monitor: 1, zone: "full", items: blank });
    expect(nextPlace([{ monitor: 2, zone: "left", items: [] }])).toEqual({
      monitor: 2,
      zone: "right",
      items: blank,
    });
    expect(nextPlace([{ monitor: 1, zone: "left-third", items: [] }]).zone).toBe("center-third");
    expect(
      nextPlace([{ monitor: 1, zone: { x: 0, y: 0, width: 1, height: 1 }, items: [] }]).zone,
    ).toBe("full");
    expect(nextPlace([{ monitor: 1, zone: "full", items: [] }]).zone).toBe("full");
  });

  it("makes ids from names", () => {
    expect(slugify("Deep Work: Writing!")).toBe("deep-work-writing");
    expect(slugify("Café résumé")).toBe("cafe-resume");
    expect(slugify("  ")).toBe("mode");
    expect(slugify("日本語")).toBe("mode");
    expect(slugify("a".repeat(80))).toBe("a".repeat(64));
    expect(slugify(`${"a".repeat(63)} b`)).toBe("a".repeat(63));
    expect(uniqueId("writing", new Set())).toBe("writing");
    expect(uniqueId("writing", new Set(["writing", "writing-2"]))).toBe("writing-3");
    expect(uniqueId("a".repeat(64), new Set(["a".repeat(64)]))).toBe(`${"a".repeat(62)}-2`);
  });

  it("finds what stops a draft from saving", () => {
    const modes = [writing, garden];
    const own = draftFromMode(writing.mode, "writing");
    expect(draftProblems(own, modes)).toEqual([]);
    expect(draftProblems({ ...own, editing: null }, modes)).toEqual([
      "Ctrl+Alt+W already opens Writing.",
    ]);
    expect(draftProblems({ ...own, hotkey: "Ctrl+Alt+G" }, modes)).toEqual([
      "Ctrl+Alt+G already opens garden.",
    ]);
    expect(draftProblems(emptyDraft(), [])).toEqual([
      "Give the mode a name.",
      "Place 1 has an empty line. Fill it in or remove it.",
    ]);
    const urls = {
      ...emptyDraft(),
      name: "Links",
      places: [
        {
          monitor: 1,
          zone: "full",
          items: [
            { kind: "url" as const, value: "example.com", file: "" },
            { kind: "url" as const, value: "javascript:alert(1)", file: "" },
            { kind: "url" as const, value: "https://example.com", file: "" },
          ],
        },
        { monitor: 1, zone: "left", items: [] },
      ],
    };
    expect(draftProblems(urls, [])).toEqual([
      "example.com is not a web address. Start it with https://",
      "javascript:alert(1) is not a web address. Start it with https://",
      "Place 2 opens nothing. Add something or remove it.",
    ]);
  });

  it("summarizes a mode", () => {
    expect(modeName(writing.mode)).toBe("Writing");
    expect(modeName(garden.mode)).toBe("garden");
    expect(modeName({ id: "x", name: "  " })).toBe("x");
    expect(modeSummary(writing.mode)).toBe("5 windows on 2 screens");
    expect(modeSummary(garden.mode)).toBe("1 window on 1 screen");
  });
});

describe("messages", () => {
  it("explains what the daemon refused", () => {
    expect(modeErrorText(new DaemonError(400, "invalid_mode", "bad zone"))).toBe(
      "The mode was not saved: bad zone",
    );
    expect(modeErrorText(new DaemonError(409, "mode_exists"))).toBe(
      "A mode with that name already exists. Pick another name.",
    );
    expect(modeErrorText(new DaemonError(409, "hotkey_taken", "Ctrl+Alt+1 already opens a"))).toBe(
      "That hotkey is taken: Ctrl+Alt+1 already opens a.",
    );
    expect(modeErrorText(new DaemonError(409, "config_mode"))).toBe(
      "That mode comes from config.json. Edit it there, or make a copy.",
    );
    expect(modeErrorText(new DaemonError(500, "boom"))).toBe("Request failed (boom).");
    expect(modeErrorText(new Error("x"))).toBe("Request failed.");
  });

  it("tells what happened in one line", () => {
    expect(noticeText({ kind: "result", id: "writing", result: partial }, nameOf)).toBe(
      "Writing: Opened 1 of 2. 1 not supported on this OS.",
    );
    expect(
      noticeText(
        { kind: "hotkey", id: "writing", status: "opened", message: "Opened 2 of 2." },
        nameOf,
      ),
    ).toBe("Writing, by hotkey: Opened 2 of 2.");
    expect(noticeText({ kind: "error", message: "Request failed." }, nameOf)).toBe(
      "Request failed.",
    );
    expect(activationTone("opened")).toBe("ok");
    expect(activationTone("partial")).toBe("attention");
    expect(activationTone("unsupported")).toBe("neutral");
    expect(activationTone("failed")).toBe("danger");
  });

  it("says how many windows a capture read", () => {
    expect(capturedText({ captured: 3, skipped: 0 })).toBe(
      "Read 3 windows from this desk. Check the list, then name the mode.",
    );
    expect(capturedText({ captured: 1, skipped: 2 })).toBe(
      "Read 1 window from this desk. Check the list, then name the mode. 2 windows could not be read, so they are left out.",
    );
  });
});

describe("modes view", () => {
  it("lists modes with what they open, their hotkey, and the right actions", () => {
    const html = list();
    expect(html).toContain('aria-labelledby="modes-title"');
    expect(html).toContain(">Writing</h2>");
    expect(html).toContain("5 windows on 2 screens");
    expect(html).toContain("Editor: draft.md");
    expect(html).toContain("example.com");
    expect(html).toContain("Terminal in notes");
    expect(html).toContain("1 more");
    expect(html).not.toContain("DeskOS Jobs");
    expect(html).toContain(">Ctrl+Alt+W</kbd>");
    expect(html).toContain('aria-label="Open Writing"');
    expect(html).toContain('aria-label="Edit Writing"');
    expect(html).toContain('aria-label="Delete Writing"');
    // A config mode is read only here: a copy can be edited.
    expect(html).toContain("From config.json");
    expect(html).toContain('aria-label="Copy garden"');
    expect(html).not.toContain('aria-label="Edit garden"');
    expect(html).not.toContain('aria-label="Delete garden"');
    expect(html).toContain(">Ctrl+Alt+G</kbd>");
    expect(html).toContain("Ctrl+Alt+G already opens home/garden");
    expect(html).toContain("Save current layout");
    expect(html).toContain("New mode");
    expect(html).not.toContain("cannot open and place windows");
    expect(html).not.toMatch(/\sstyle="/);
  });

  it("says when this computer cannot place windows", () => {
    const html = list({ desk: desk({ windowLayout: false }) });
    expect(html).toContain(
      "DeskOS cannot open and place windows on this computer yet. You can make modes now; opening one shows what is not supported.",
    );
  });

  it("names hotkeys the way this computer does", () => {
    expect(list({ desk: desk({}, "mac") })).toContain(">Control+Option+W</kbd>");
  });

  it("shows an empty state and a loading state", () => {
    const empty = list({ modes: [] });
    expect(empty).toContain("No modes yet");
    expect(empty).toContain("Give it a hotkey to switch from anywhere.");
    expect(list({ modes: null })).toContain("Loading");
  });

  it("shows what happened to each window, unsupported ones included (F2 AC3)", () => {
    const html = list({ notice: { kind: "result", id: "writing", result: partial } });
    expect(html).toContain('role="status"');
    expect(html).toContain("Writing: Opened 1 of 2. 1 not supported on this OS.");
    expect(html).toContain('data-status="unsupported"');
    expect(html).toContain("Not supported on this OS");
    expect(html).toContain("Screen 2, full screen");
    expect(html).toContain("virtual desktops are not supported");
    expect(html).toContain("Layout screen 2 opens on desktop 2 of screen 1.");
  });

  it("shows a refusal as an alert", () => {
    const html = list({ notice: { kind: "error", message: "That mode no longer exists." } });
    expect(html).toContain('role="alert"');
    expect(html).toContain("That mode no longer exists.");
  });

  it("marks the mode that is opening", () => {
    expect(list({ busy: "open:writing" })).toContain("Opening…");
  });
});

describe("mode editor", () => {
  const render = (editor: Parameters<typeof ModeEditor>[0]["editor"], platform = "windows") =>
    renderToString(
      <ModeEditor
        editor={editor}
        desk={desk({}, platform)}
        busy={false}
        views={deskosViews("Jobs")}
        onChange={noop}
        onSave={noop}
        onCancel={noop}
      />,
    );

  it("edits every part of a mode", () => {
    const html = render({
      draft: draftFromMode(writing.mode, "writing"),
      problems: [],
      captured: null,
    });
    expect(html).toContain("Edit mode");
    expect(html).toContain("All modes");
    expect(html).toContain('id="mode-name"');
    expect(html).toContain('value="Writing"');
    expect(html).toContain('aria-labelledby="mode-hotkey-label mode-hotkey"');
    expect(html).toContain(">Ctrl+Alt+W</button>");
    expect(html).toContain('aria-label="Place 1"');
    expect(html).toContain('aria-label="Place 3"');
    expect(html).toContain('aria-label="Remove place 1"');
    expect(html).toMatch(/<option value="left" selected="">Left half<\/option>/);
    expect(html).toMatch(/<option value="2" selected="">2<\/option>/);
    expect(html).toContain('value="~/notes/draft.md"');
    expect(html).toContain('value="https://example.com/style"');
    expect(html).toMatch(/<option value="jobs" selected="">Jobs<\/option>/);
    expect(html).toContain("Add a place");
    expect(html).toContain('aria-label="Add another to place 3"');
    expect(html).toContain("Save mode");
    expect(html).not.toContain('role="alert"');
    expect(html).not.toMatch(/\sstyle="/);
  });

  it("starts a new mode with no hotkey and nothing to remove", () => {
    const html = render({ draft: emptyDraft(), problems: [], captured: null });
    expect(html).toContain("New mode");
    expect(html).toContain(">None</button>");
    expect(html).not.toContain("Remove place");
    expect(html).not.toContain('aria-label="Remove line"');
  });

  it("keeps a custom zone as a choice", () => {
    const html = render({ draft: draftFromMode(garden.mode, null), problems: [], captured: null });
    expect(html).toMatch(/<option value="custom" selected="">Custom area<\/option>/);
  });

  it("explains a captured layout and what blocks saving", () => {
    const html = render({
      draft: { ...emptyDraft(), name: "" },
      problems: ["Give the mode a name."],
      captured: { captured: 3, skipped: 1 },
    });
    expect(html).toContain("New mode from this desk");
    expect(html).toContain("Read 3 windows from this desk.");
    expect(html).toContain('role="alert"');
    expect(html).toContain("Give the mode a name.");
  });
});

describe("modes in the shell", () => {
  const client = new DaemonClient({
    baseUrl: "",
    token: "t",
    fetch: (async () => new Response("{}", { status: 500 })) as typeof fetch,
  });
  const workspaces = [{ id: "a", name: "Day job", type: "employer" }];

  it("has its own view in the sidebar and opens modes from the palette", () => {
    const html = renderToString(
      <App
        client={client}
        stream={null}
        registry={createDefaultPanelRegistry()}
        initial={{
          workspaces,
          current: "a",
          view: "modes",
          paletteOpen: true,
          modes: { modes: [writing, garden], desk: desk() },
        }}
      />,
    );
    expect(html).toMatch(/aria-current="page"[^>]*>(<svg[\s\S]*?<\/svg>)?<span>Modes<\/span>/);
    expect(html).toContain(">Writing</h2>");
    expect(html).toContain("Go to Modes");
    expect(html).toContain("Mode: Writing");
    expect(html).toContain("Mode: garden");
    expect(html).toMatch(/Mode: Writing[\s\S]*?Ctrl\+Alt\+W/);
  });

  it("shows a result over other views so a hotkey is never silent", () => {
    const html = renderToString(
      <App
        client={client}
        stream={null}
        registry={createDefaultPanelRegistry()}
        initial={{
          workspaces,
          current: "a",
          view: "approvals",
          modes: {
            modes: [writing],
            desk: desk(),
            notice: {
              kind: "hotkey",
              id: "writing",
              status: "unsupported",
              message: "Not supported on this OS: opening and placing windows.",
            },
          },
        }}
      />,
    );
    expect(html).toContain(
      "Writing, by hotkey: Not supported on this OS: opening and placing windows.",
    );
    expect(html).toContain(">Details</button>");
  });

  it("opens the editor in place of the list", () => {
    const html = renderToString(
      <App
        client={client}
        stream={null}
        registry={createDefaultPanelRegistry()}
        initial={{
          workspaces,
          current: "a",
          view: "modes",
          modes: {
            modes: [writing],
            desk: desk(),
            editor: { draft: emptyDraft(), problems: [], captured: null },
          },
        }}
      />,
    );
    expect(html).toContain('aria-labelledby="mode-editor-title"');
    expect(html).not.toContain(">Writing</h2>");
  });

  it("renders the banner on its own", () => {
    const html = renderToString(
      <ModeBanner
        notice={{ kind: "error", message: "Reading open windows is not supported on this OS." }}
        nameOf={nameOf}
        onDetails={noop}
        onDismiss={noop}
      />,
    );
    expect(html).toContain('data-tone="danger"');
    expect(html).toContain("Reading open windows is not supported on this OS.");
    expect(html).not.toContain("Details");
  });
});
