import { describe, expect, it } from "vitest";
import { workItemSchema } from "../entities/notes.ts";
import type { ContextSubject } from "./provider.ts";
import { fieldNamesNote, referencesOf, targetIsNote, textHasLink, tidyLink } from "./references.ts";

const at = "2026-12-30T09:00:00Z";
function subject(title: string, fields: Record<string, unknown> = {}, body = ""): ContextSubject {
  const item = workItemSchema.parse({
    id: "w1",
    type: "work-item",
    title,
    created_at: at,
    updated_at: at,
    ...fields,
  });
  return { id: "w1", title, status: item.status, path: "Work/w1.md", item, body };
}

describe("what a work item names", () => {
  it("reads its fields and its text", () => {
    const refs = referencesOf(
      subject(
        "Fix the login timeout",
        {
          source: "tracker",
          source_ref: "issue:7",
          links: ["[[People/Sam|Sam]]", "chat/message:C1:1", "https://example.com/items/1/"],
        },
        "See [[Launch plan#Dates]] and (https://example.com/items/2). Also https://example.com/items/1.",
      ),
    );
    expect(refs).toEqual({
      ids: ["chat/message:C1:1", "issue:7", "tracker/issue:7"],
      notes: ["People/Sam", "Launch plan"],
      links: ["https://example.com/items/1", "https://example.com/items/2"],
      words: ["fix", "login", "timeout"],
    });
  });

  it("does not go by a title of one word", () => {
    expect(referencesOf(subject("The budget")).words).toEqual([]);
  });

  it("stays quick on text made to be slow", () => {
    const started = performance.now();
    referencesOf(subject("Two words", {}, "[[".repeat(200_000)));
    referencesOf(subject("Two words", {}, "https://".repeat(50_000)));
    referencesOf(subject("Two words", {}, `https://a.example/${".".repeat(200_000)}`));
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("addresses", () => {
  it("have one spelling, and lead to one thing", () => {
    expect(tidyLink("https://Example.com/a/,")).toBe("https://example.com/a");
    expect(tidyLink("https://example.com/?id=4")).toBe("https://example.com/?id=4");
    for (const no of ["https://example.com", "https://example.com/", "http://example.com/a", "x"]) {
      expect(tidyLink(no)).toBeNull();
    }
  });

  it("are found whole, not as the start of a longer one", () => {
    const link = "https://example.com/items/1";
    for (const yes of ["", ".", " and more", ")", "#note", "?tab=2", "/", ". Then", "/)"]) {
      expect(textHasLink(`see ${link}${yes}`, link), yes).toBe(true);
    }
    for (const no of ["2", "/more", "-b", "_b", ".zip", "%20"]) {
      expect(textHasLink(`see ${link}${no}`, link), no).toBe(false);
    }
    expect(textHasLink(`${link}2 then HTTPS://EXAMPLE.com/items/1`, link)).toBe(true);
  });
});

describe("notes named by a link", () => {
  const note = { path: "Threads/thread-Launch-a1.md", id: "t1" };
  it("go by path, file name, or id", () => {
    for (const yes of ["Threads/thread-launch-a1", "thread-Launch-a1.md", "t1"]) {
      expect(targetIsNote(yes, note), yes).toBe(true);
    }
    for (const no of ["launch-a1", "Other/thread-launch-a1", "T1", ""]) {
      expect(targetIsNote(no, note), no).toBe(false);
    }
  });

  it("are read from a field as an id or a wikilink", () => {
    expect(fieldNamesNote("t1", note)).toBe(true);
    expect(fieldNamesNote("[[thread-launch-a1|Launch]]", note)).toBe(true);
    expect(fieldNamesNote("thread-launch-a1", note)).toBe(false);
    expect(fieldNamesNote(7, note)).toBe(false);
  });
});
