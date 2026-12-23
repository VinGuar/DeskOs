import { rawItemSchema } from "@deskos/core";
import { describe, expect, it } from "vitest";
import { type PasteInput, type PasteKind, pasteInputSchema, readPaste } from "./item.ts";

const read = (kind: PasteKind, input: PasteInput) =>
  rawItemSchema.parse(readPaste(kind, pasteInputSchema.parse(input)));

describe("a pasted email", () => {
  it("with its headers is read like a mail file", () => {
    const text = [
      "X-Gmail-Labels: Trash",
      "From: Sam <sam@example.com>",
      "Date: Wed, 23 Dec 2026 03:52:00 -0500",
      "Subject: Lunch",
      "",
      "Noon?",
    ].join("\n");
    expect(read("email", { text })).toMatchObject({
      kind: "email.message",
      occurred_at: "2026-12-23T08:52:00.000Z",
      data: {
        from: { email: "sam@example.com", name: "Sam" },
        subject: "Lunch",
        text: "Noon?",
        manual_source: true,
      },
    });
  });

  it.each(["Date: Friday\nPlace: here", "From: Sam\nSee you there", "Just words"])(
    "without them is only text: %j",
    (text) => {
      const item = read("email", { text });
      expect(item.data).toMatchObject({ text, subject: "", manual_source: true });
      expect(item.occurred_at).toBeUndefined();
      expect(item.data).not.toHaveProperty("from");
    },
  );

  it("takes what the owner says about it, and then reads no headers", () => {
    const item = read("email", {
      text: "From: other@example.com\n\nHi",
      from: "Sam <sam@example.com>",
      subject: "Plan\nfor Monday",
      at: "2026-12-23T10:00:00-05:00",
    });
    expect(item).toMatchObject({
      occurred_at: "2026-12-23T15:00:00.000Z",
      data: {
        from: { email: "sam@example.com" },
        subject: "Plan for Monday",
        text: "From: other@example.com\n\nHi",
      },
    });
  });
});

describe("pasted chat", () => {
  it("is one item, however many wrote it", () => {
    const text = "Kim: ready?\nSam: yes";
    expect(read("chat", { text, from: "Kim", channel: "#plans" })).toMatchObject({
      kind: "chat.message",
      data: { text, from: { name: "Kim" }, channel: "#plans", manual_source: true },
    });
  });

  it("keeps the beginning of a long one, without invisible characters", () => {
    const hidden = String.fromCodePoint(0x200b);
    const { data } = read("chat", { text: `a${hidden}b${"x".repeat(30_000)}` });
    expect(data).toMatchObject({ text: `ab${"x".repeat(19_998)}`, text_cut: true });
  });
});

describe("the id", () => {
  it("is the same for the same paste only", () => {
    const id = (input: PasteInput) => read("chat", input).source_id;
    expect(id({ text: "hi" })).toBe(id({ text: "hi \n", from: " " }));
    const others = [
      { text: "hi" },
      { text: "hi", from: "Sam" },
      { text: "hi", channel: "Sam" },
      { text: "hi", at: "2026-12-23T10:00:00Z" },
    ].map(id);
    expect(new Set(others).size).toBe(4);
  });
});

it.each<[PasteKind, PasteInput, RegExp]>([
  ["chat", { text: " \n" }, /no text/],
  ["chat", { text: "hi", subject: "x" }, /no subject/],
  ["email", { text: "hi", channel: "x" }, /no channel/],
  ["email", { text: "hi", from: "Sam" }, /email address/],
])("refuses for %s: %j", (kind, input, message) => {
  expect(() => read(kind, input)).toThrow(message);
});
