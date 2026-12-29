import { describe, expect, it } from "vitest";
import { type Place, peopleIn, plainText, toItem } from "./message.ts";
import { messageSchema } from "./schemas.ts";

const names = new Map([
  ["U0ANN", "Ann"],
  ["U0ME", "Grace"],
]);
const place: Place = {
  chat: "C01",
  name: "general",
  direct: false,
  me: "U0ME",
  url: "https://acme.slack.com/",
};
const message = (fields: object) =>
  messageSchema.parse({ type: "message", ts: "1767225600.000100", user: "U0ANN", ...fields });
const read = (fields: object, at: Partial<Place> = {}) =>
  toItem(message(fields), { ...place, ...at }, names)?.data;

describe("plainText", () => {
  it.each([
    ["hi <@U0ANN>, ask <@U0BOB|bob> or <@U0CY>", "hi @Ann, ask @bob or @U0CY"],
    ["see <#C02|random> and <#C03>", "see #random and #C03"],
    ["<!here> <!channel> <!subteam^S01|@ops> <!subteam^S02>", "@here @channel @ops @group"],
    ["<!date^1392734382^{date}|Feb 18>", "Feb 18"],
    ["<https://a.example/?x=1&amp;y=2>", "https://a.example/?x=1&y=2"],
    ["<https://evil.example|https://bank.example>", "https://bank.example (https://evil.example)"],
    ["<mailto:a@b.example|a@b.example>", "a@b.example"],
    ["1 &lt; 2 &amp;&amp; 3 &gt; 2", "1 < 2 && 3 > 2"],
    ["&amp;lt;b&amp;gt;", "&lt;b&gt;"],
    ["a < b", "a < b"],
  ])("reads %s", (raw, plain) => {
    expect(plainText(raw, names)).toBe(plain);
  });

  it("stays fast on hostile text", () => {
    const started = performance.now();
    plainText("<".repeat(80_000), names);
    plainText("<@".repeat(40_000), names);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("toItem", () => {
  it("gives the shared chat shape", () => {
    expect(toItem(message({ text: "hello <@U0ME>" }), place, names)).toEqual({
      source_id: "message:C01:1767225600.000100",
      kind: "chat.message",
      raw: ["text"],
      occurred_at: "2026-01-01T00:00:00.000Z",
      data: {
        id: "C01:1767225600.000100",
        from: { id: "U0ANN", name: "Ann" },
        channel: "general",
        text: "hello @Grace",
        link: "https://acme.slack.com/archives/C01/p1767225600000100",
        mentions_me: true,
      },
    });
  });

  it("marks replies, direct messages, and the owner's own", () => {
    const data = read(
      { text: "yes", user: "U0ME", thread_ts: "1767225500.000000" },
      { direct: true },
    );
    expect(data).toMatchObject({
      thread_id: "C01:1767225500.000000",
      link: "https://acme.slack.com/archives/C01/p1767225600000100?thread_ts=1767225500.000000&cid=C01",
      direct: true,
      from_me: true,
    });
    expect(data).not.toHaveProperty("mentions_me");
  });

  it("has no link without a trusted address", () => {
    expect(read({ text: "x" }, { url: undefined })).not.toHaveProperty("link");
  });

  it("reads what bots put in blocks and attachments", () => {
    const blocks = [
      { type: "section", text: { type: "mrkdwn", text: "Build failed" }, fields: [{ text: "A" }] },
      { type: "context", elements: [{ type: "image" }, { type: "mrkdwn", text: "main" }] },
      7,
    ];
    const attachments = [
      { title: "Alert", text: "disk full", fallback: "unused" },
      { fallback: "only this" },
      { from_url: "https://a.example", text: "a preview" },
    ];
    const bot = { user: undefined, username: "Builder", subtype: "bot_message" };
    expect(read({ ...bot, text: "", blocks, attachments })).toMatchObject({
      from: { name: "Builder" },
      text: "Build failed\nA\nmain\nAlert\ndisk full\nonly this",
    });
    // With a text of its own, blocks only repeat it.
    expect(read({ text: "said", blocks })).toMatchObject({ text: "said" });
  });

  it("names files, and leaves out messages with nothing in them", () => {
    expect(read({ text: "", files: [{ name: "plan.pdf" }, { mode: "tombstone" }] })).toMatchObject({
      text: "",
      files: ["plan.pdf"],
    });
    expect(read({ text: " " })).toBeUndefined();
  });

  it("drops invisible characters and cuts long text", () => {
    expect(read({ text: "a\u200bb" })).toMatchObject({ text: "ab" });
    const long = read({ text: "x".repeat(30_000) }) as { text: string; text_cut?: true };
    expect(long.text).toHaveLength(20_000);
    expect(long.text_cut).toBe(true);
  });

  it("asks for few names, whoever is listed", () => {
    const crowd = Array.from({ length: 100 }, (_, i) => `<@U${100 + i}>`).join(" ");
    expect(peopleIn(message({ text: crowd }))).toHaveLength(20);
    expect(peopleIn(message({ text: "x", username: "Hook" }))).toEqual([]);
  });
});
