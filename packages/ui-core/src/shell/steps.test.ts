import { describe, expect, it } from "vitest";
import { count, formatRelative, formatUntil, withArticle } from "./format.ts";
import { describeTool, shortPath, stepsSummary } from "./steps.ts";

describe("tool steps in plain words", () => {
  const root = "C:\\work\\sandbox";
  const step = (tool: string, input: unknown) => {
    const s = describeTool(tool, input, root);
    return `${s.verb}|${s.target}`;
  };

  it("names what each tool did and to what", () => {
    expect(step("Read", { file_path: "C:\\work\\sandbox\\src\\a.js" })).toBe("Read|src/a.js");
    expect(step("Write", { file_path: "C:/work/sandbox/notes.md" })).toBe("Wrote|notes.md");
    expect(step("Edit", { file_path: "/elsewhere/b.js" })).toBe("Edited|/elsewhere/b.js");
    expect(step("MultiEdit", { file_path: `${root}\\c.js` })).toBe("Edited|c.js");
    expect(step("LS", { path: root })).toBe("Listed|.");
    expect(step("Glob", { pattern: "**/*.ts", path: `${root}\\src` })).toBe(
      "Found files|**/*.ts in src",
    );
    expect(step("Grep", { pattern: "TODO" })).toBe('Searched for|"TODO"');
    expect(step("Bash", { command: "npm test\nnpm run lint" })).toBe("Ran|npm test …");
    expect(step("WebFetch", { url: "https://example.test" })).toBe("Opened|https://example.test");
    expect(step("WebSearch", { query: "node test runner" })).toBe(
      'Searched the web for|"node test runner"',
    );
    expect(step("TodoWrite", { todos: [{}, {}] })).toBe("Updated its plan|2 steps");
    expect(step("Task", { description: "Look around" })).toBe("Started a helper|Look around");
    expect(step("Mystery", { thing: "value", n: 1 })).toBe("Mystery|value");
    expect(step("", null)).toBe("Used a tool|");
  });

  it("treats odd input as nothing to show", () => {
    expect(step("Read", "not an object")).toBe("Read|");
    expect(step("Read", [1, 2])).toBe("Read|");
    expect(step("Bash", { command: 5 })).toBe("Ran|");
  });

  it("clips long targets, keeping the start of commands and the end of paths", () => {
    const long = `${root}\\${"deep\\".repeat(60)}file.js`;
    const path = describeTool("Read", { file_path: long }, root).target;
    expect(path.startsWith("…")).toBe(true);
    expect(path.endsWith("file.js")).toBe(true);
    const cmd = describeTool("Bash", { command: `echo ${"x".repeat(400)}` }).target;
    expect(cmd.startsWith("echo ")).toBe(true);
    expect(cmd.endsWith("…")).toBe(true);
    expect(cmd.length).toBe(160);
  });

  it("shows paths from the sandbox folder, ignoring case and slash style", () => {
    expect(shortPath("c:/WORK/sandbox/x/y.md", root)).toBe("x/y.md");
    expect(shortPath("C:\\work\\sandboxes\\y.md", root)).toBe("C:/work/sandboxes/y.md");
    expect(shortPath("", root)).toBe("");
  });

  it("sums up a group of steps", () => {
    expect(
      stepsSummary([
        { kind: "read" },
        { kind: "read" },
        { kind: "run" },
        { kind: "edit" },
        { kind: "plan" },
      ]),
    ).toBe("Read 2 files, edited 1 file, ran 1 command, updated its plan");
    expect(stepsSummary([{ kind: "search" }, { kind: "search" }])).toBe("Searched 2 times");
    expect(stepsSummary([])).toBe("0 steps");
  });
});

describe("format helpers", () => {
  const now = Date.parse("2026-06-15T12:00:00.000Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it("says how long ago, then a date", () => {
    expect(formatRelative(ago(10_000), now)).toBe("just now");
    expect(formatRelative(ago(5 * 60_000), now)).toBe("5 min ago");
    expect(formatRelative(ago(3 * 3_600_000), now)).toBe("3 h ago");
    expect(formatRelative(ago(30 * 3_600_000), now)).toBe("yesterday");
    expect(formatRelative(ago(4 * 86_400_000), now)).toBe("4 days ago");
    expect(formatRelative(ago(40 * 86_400_000), now)).not.toContain("ago");
    expect(formatRelative("not a date", now)).toBe("not a date");
  });

  it("says how long until", () => {
    const at = (ms: number) => new Date(now + ms).toISOString();
    expect(formatUntil(at(-1000), now)).toBe("now");
    expect(formatUntil(at(20_000), now)).toBe("in 1 min");
    expect(formatUntil(at(2 * 3_600_000), now)).toBe("in 2 h");
    expect(formatUntil(at(26 * 3_600_000), now)).toBe("tomorrow");
    expect(formatUntil(at(6 * 86_400_000), now)).toBe("in 6 days");
  });

  it("picks the article and the plural", () => {
    expect(withArticle("agent run")).toBe("an agent run");
    expect(withArticle("job")).toBe("a job");
    expect(count(1, "file")).toBe("1 file");
    expect(count(3, "file")).toBe("3 files");
    expect(count(2, "box", "boxes")).toBe("2 boxes");
  });
});
