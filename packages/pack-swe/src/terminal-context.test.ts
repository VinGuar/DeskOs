import { type ContextSubject, type TerminalRecord, workItemSchema } from "@deskos/core";
import { describe, expect, it } from "vitest";
import { TerminalContextProvider } from "./index.ts";

const AT = "2026-12-30T09:00:00.000Z";

function record(command: string, fields: Partial<TerminalRecord> = {}): TerminalRecord {
  return {
    id: "r",
    workspace_id: "ws",
    command,
    folder: "",
    checkout: null,
    exit_code: null,
    output: null,
    ended_at: AT,
    ...fields,
  };
}

function subject(title: string, status = "open"): ContextSubject {
  const item = workItemSchema.parse({
    id: "w1",
    type: "work-item",
    title,
    status,
    created_at: AT,
    updated_at: AT,
  });
  return { id: "w1", title, status: item.status, path: "Work/w1.md", item, body: "" };
}

const provider = (records: TerminalRecord[]) =>
  new TerminalContextProvider({
    workspaceId: "ws",
    list: async () => records,
    subscribe: () => () => {},
  });

describe("what the terminal says about a work item", () => {
  it("tells the last commands run on its branch, and the end of what the last one printed", async () => {
    const lines = Array.from({ length: 8 }, (_, i) => `line ${i}`).join("\n\n");
    const facts = await provider([
      record("pnpm lint", { checkout: "main" }),
      record("pnpm test", { checkout: "ab-12-pond", exit_code: 1, folder: "web", output: lines }),
      record("ls", { checkout: "ab-12-pond", exit_code: 0, output: "a.ts" }),
      record("pnpm test", { checkout: "ab-12-pond", exit_code: 0, folder: "web" }),
      record("pnpm build", { checkout: "ab-12-pond", exit_code: 2, output: "x".repeat(300) }),
      record("pwd", { checkout: "ab-12-pond" }),
    ]).collect(subject("AB-12 Pond"));
    expect(facts).toEqual([
      {
        label: "Command",
        value: "pnpm test (failed with code 1, in web)\nline 3\nline 4\nline 5\nline 6\nline 7",
        observed_at: AT,
        activity: "item",
      },
      { label: "Command", value: "ls (worked)", observed_at: AT, activity: "item" },
      {
        label: "Command",
        value: `pnpm build (failed with code 2)\n${"x".repeat(200)}...`,
        observed_at: AT,
        activity: "item",
      },
    ]);
  });

  it("without one, tells an item in progress what ran last, and others nothing", async () => {
    const p = provider([record("pnpm lint", { checkout: "main" })]);
    expect(await p.collect(subject("Pond", "in_progress"))).toEqual([
      { label: "Last command here", value: "pnpm lint", observed_at: AT, activity: "workspace" },
    ]);
    expect(await p.collect(subject("Pond"))).toEqual([]);
    expect(await provider([]).collect(subject("Pond", "in_progress"))).toEqual([]);
  });

  it("passes on when the history changes", () => {
    let changed = () => {};
    const p = new TerminalContextProvider({
      workspaceId: "ws",
      list: async () => [],
      subscribe: (fn) => {
        changed = fn;
        return () => {};
      },
    });
    let heard = 0;
    p.watch(() => heard++);
    changed();
    expect(heard).toBe(1);
  });
});
