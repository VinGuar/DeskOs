import { describe, expect, it } from "vitest";
import { filterCommands, matchScore, type PaletteCommand } from "./palette.ts";

const cmd = (id: string, title: string, keywords?: string[]): PaletteCommand => ({
  id,
  title,
  ...(keywords ? { keywords } : {}),
  run: () => {},
});

describe("command palette matching", () => {
  it("matches in-order subsequences, case-insensitively", () => {
    expect(matchScore("Go to Approvals", "appr")).toBeGreaterThan(0);
    expect(matchScore("Go to Approvals", "GTA")).toBeGreaterThan(0);
    expect(matchScore("Go to Approvals", "zz")).toBe(-1);
    expect(matchScore("Go to Approvals", "slavorppa")).toBe(-1);
    expect(matchScore("anything", "")).toBe(0);
  });

  it("prefers word starts and consecutive runs", () => {
    expect(matchScore("Audit log", "aud")).toBeGreaterThan(matchScore("Theme: dark auburn", "aud"));
    expect(matchScore("Pause all automation", "pa")).toBeGreaterThan(
      matchScore("Open a panel", "pa"),
    );
  });

  it("filters, ranks, searches keywords, and keeps order on ties", () => {
    const commands = [
      cmd("1", "Go to Dashboard"),
      cmd("2", "Go to Approvals"),
      cmd("3", "Pause all automation", ["kill switch"]),
      cmd("4", "Go to Audit log"),
    ];
    expect(filterCommands(commands, "").map((c) => c.id)).toEqual(["1", "2", "3", "4"]);
    expect(filterCommands(commands, "kill").map((c) => c.id)).toEqual(["3"]);
    expect(filterCommands(commands, "go to").map((c) => c.id)).toEqual(["1", "2", "4"]);
    expect(filterCommands(commands, "audit")[0]?.id).toBe("4");
    expect(filterCommands(commands, "qqq")).toEqual([]);
  });
});
