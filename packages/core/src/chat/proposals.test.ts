import { describe, expect, it } from "vitest";
import { chatProposalSchema } from "./conversation-store.ts";
import { CHAT_SYSTEM_PROMPT } from "./prompt.ts";
import {
  applyProposalEdits,
  extractProposals,
  InvalidProposalEditError,
  MAX_PROPOSALS_PER_ANSWER,
} from "./proposals.ts";

const sent = [
  { ref: "S1", kind: "note", id: "Notes/plan.md", title: "Plan" },
  { ref: "S2", kind: "thread", id: "t-42", title: "Budget question from Sam" },
];

const block = (kind: string, head: string[], body: string) =>
  [`::: proposal ${kind}`, ...head, "---", body, ":::"].join("\n");

describe("extractProposals (F13, M2b-T03)", () => {
  it("takes each kind out of the text in order and keeps the rest", () => {
    const answer = [
      "Here is a plan [S1].",
      "",
      block("note", ["title: Afternoon plan"], "1. Budget\n2. Call Sam"),
      "",
      block(
        "work-item",
        ["title: Send the budget", "due: 2026-12-23", "priority: High"],
        "Numbers first.",
      ),
      block("job", ["title: Tidy the config"], "Split the loader into two files."),
      block("reply", ["to: S2"], "Sam, I will send it tomorrow."),
      "",
      "Anything else?",
    ].join("\n");
    const out = extractProposals(answer, sent);
    expect(out.content).toBe("Here is a plan [S1].\n\nAnything else?");
    expect(out.proposals).toEqual([
      {
        id: "P1",
        kind: "note",
        title: "Afternoon plan",
        body: "1. Budget\n2. Call Sam",
        status: "open",
      },
      {
        id: "P2",
        kind: "work-item",
        title: "Send the budget",
        body: "Numbers first.",
        due: "2026-12-23",
        priority: "high",
        status: "open",
      },
      {
        id: "P3",
        kind: "job",
        title: "Tidy the config",
        body: "Split the loader into two files.",
        status: "open",
      },
      {
        id: "P4",
        kind: "reply",
        title: "Reply to Budget question from Sam",
        body: "Sam, I will send it tomorrow.",
        target: { ref: "S2", kind: "thread", id: "t-42", title: "Budget question from Sam" },
        status: "open",
      },
    ]);
    for (const p of out.proposals) expect(chatProposalSchema.parse(p)).toBeTruthy();
  });

  it("parses the example the system prompt teaches", () => {
    const lines = CHAT_SYSTEM_PROMPT.split("\n");
    const start = lines.indexOf("::: proposal KIND");
    const example = lines
      .slice(start, start + 5)
      .join("\n")
      .replace("KIND", "note");
    expect(extractProposals(example, []).proposals).toMatchObject([
      { kind: "note", title: "a short title", body: "the text" },
    ]);
  });

  it("accepts CRLF and a missing separator", () => {
    const answer = "::: proposal note\r\ntitle: T\r\nbody line\r\n:::\r\n";
    expect(extractProposals(answer, []).proposals).toMatchObject([
      { title: "T", body: "body line" },
    ]);
  });

  it.each([
    ["an unknown kind", block("email", ["title: x"], "y")],
    ["a missing title", block("note", [], "y")],
    ["a job with no instructions", ["::: proposal job", "title: x", "---", ":::"].join("\n")],
    ["a bad date", block("work-item", ["title: x", "due: 2026-02-30"], "y")],
    ["a bad priority", block("work-item", ["title: x", "priority: asap"], "y")],
    ["a reply to a ref that was not sent", block("reply", ["to: S9"], "hi")],
    ["a reply with no text", ["::: proposal reply", "to: S2", "---", ":::"].join("\n")],
    ["an unterminated block", "::: proposal note\ntitle: x\n---\ntext"],
    ["a long title", block("note", [`title: ${"t".repeat(201)}`], "y")],
    ["a body over the cap", block("note", ["title: x"], "b".repeat(20_001))],
  ])("leaves %s in the text as written", (_name, text) => {
    const out = extractProposals(`Before\n${text}\nAfter`, sent);
    expect(out.proposals).toEqual([]);
    expect(out.content).toBe(`Before\n${text}\nAfter`.trim());
  });

  it("treats header-like lines after an unknown header as body", () => {
    const out = extractProposals(block("note", ["title: x", "to: S2"], "body"), sent);
    expect(out.proposals[0]).toMatchObject({ title: "x", body: "to: S2\n---\nbody" });
  });

  it("does not let a block swallow the next one", () => {
    const answer = `::: proposal note\ntitle: a\n${block("note", ["title: b"], "c")}`;
    const out = extractProposals(answer, []);
    expect(out.proposals).toMatchObject([{ title: "b" }]);
    expect(out.content).toBe("::: proposal note\ntitle: a");
  });

  it(`keeps at most ${MAX_PROPOSALS_PER_ANSWER}; the rest stay as text`, () => {
    const answer = Array.from({ length: 7 }, (_, i) => block("note", [`title: n${i}`], "x")).join(
      "\n",
    );
    const out = extractProposals(answer, []);
    expect(out.proposals.map((p) => p.title)).toEqual(["n0", "n1", "n2", "n3", "n4"]);
    expect(out.content).toContain("title: n5");
    expect(out.content).toContain("title: n6");
  });
});

describe("applyProposalEdits", () => {
  const item = chatProposalSchema.parse({
    id: "P1",
    kind: "work-item",
    title: "Send the budget",
    body: "x",
    due: "2026-12-23",
    priority: "high",
  });

  it("applies and clears fields the kind allows", () => {
    expect(
      applyProposalEdits(item, { title: "  Send it  ", due: null, priority: "low", body: " y " }),
    ).toMatchObject({ title: "Send it", body: "y", priority: "low", status: "open" });
    expect(applyProposalEdits(item, { due: null }).due).toBeUndefined();
    expect(applyProposalEdits(item)).toEqual(item);
  });

  it("refuses fields the kind does not have, unknown keys, and empty text", () => {
    const reply = chatProposalSchema.parse({
      id: "P2",
      kind: "reply",
      title: "Reply to x",
      body: "hi",
      target: { ref: "S2", kind: "thread", id: "t" },
    });
    expect(() => applyProposalEdits(reply, { title: "new" })).toThrow(InvalidProposalEditError);
    expect(() => applyProposalEdits(reply, { body: "  " })).toThrow(/needs text/);
    expect(() => applyProposalEdits(item, { status: "accepted" } as never)).toThrow(
      InvalidProposalEditError,
    );
    expect(() => applyProposalEdits(item, { due: "tomorrow" })).toThrow(InvalidProposalEditError);
  });
});
