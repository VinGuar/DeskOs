import { visibleText as visible } from "@deskos/core";
import { describe, expect, it } from "vitest";
import { readMessage, readPeople, toItem } from "./gmail-message.ts";
import { htmlToText } from "./gmail-text.ts";
import { gmailMessageSchema } from "./schemas.ts";

const b64 = (text: string | Uint8Array) => Buffer.from(text as string).toString("base64url");
const char = String.fromCodePoint;
const headers = (all: Record<string, string>) =>
  Object.entries(all).map(([name, value]) => ({ name, value }));
const part = (mimeType: string, text: string, more: object = {}) => ({
  mimeType,
  body: { size: text.length, data: b64(text) },
  ...more,
});
const message = (payload: object, more: object = {}) =>
  gmailMessageSchema.parse({ id: "a1", payload, ...more });
const read = (payload: object) => readMessage(message(payload));

describe("readMessage", () => {
  it("gives a message in a shape of its own", () => {
    const item = toItem(
      message(
        {
          mimeType: "multipart/mixed",
          headers: headers({
            From: '"Lee, Kim" <kim@example.com>',
            To: "me@example.com",
            CC: "Sam <sam@example.com>",
            "Reply-To": "team@example.com",
            Subject: "Plan\r\n for Monday",
            "Message-ID": "<1@example.com>",
            "In-Reply-To": "<0@example.com>",
            References: "<x@example.com> <0@example.com>",
            "List-Unsubscribe": "<https://example.com/u>",
          }),
          parts: [
            {
              mimeType: "multipart/alternative",
              parts: [
                part("text/plain", "Hello\r\n\r\n\r\n\r\nthere  \r\n"),
                part("text/html", "x"),
              ],
            },
            {
              mimeType: "application/pdf",
              filename: "plan.pdf",
              body: { attachmentId: "z", size: 9 },
            },
          ],
        },
        {
          threadId: "t1",
          labelIds: ["INBOX", "UNREAD"],
          snippet: "It&#39;s &lt;here&gt;",
          internalDate: "1766480000000",
          raw: "dropped",
        },
      ),
    );
    expect(item).toEqual({
      source_id: "message:a1",
      kind: "email.message",
      occurred_at: "2025-12-23T08:53:20.000Z",
      data: {
        id: "a1",
        thread_id: "t1",
        labels: ["INBOX", "UNREAD"],
        subject: "Plan for Monday",
        from: { email: "kim@example.com", name: "Lee, Kim" },
        reply_to: [{ email: "team@example.com" }],
        to: [{ email: "me@example.com" }],
        cc: [{ email: "sam@example.com", name: "Sam" }],
        message_id: "1@example.com",
        in_reply_to: "0@example.com",
        references: ["x@example.com", "0@example.com"],
        bulk: true,
        snippet: "It's <here>",
        text: "Hello\n\nthere",
        attachments: [{ name: "plan.pdf", type: "application/pdf", size: 9 }],
      },
    });
  });

  it("copes with a message that has next to nothing", () => {
    expect(toItem(gmailMessageSchema.parse({ id: "a1", internalDate: "soon" }))).toEqual({
      source_id: "message:a1",
      kind: "email.message",
      data: {
        id: "a1",
        labels: [],
        subject: "",
        to: [],
        cc: [],
        bulk: false,
        snippet: "",
        text: "",
        attachments: [],
      },
    });
  });

  it("uses the HTML when there is no plain text", () => {
    const html = part("text/html", "<p>Hi <b>there</b></p>");
    expect(read(html).text).toBe("Hi there");
    expect(
      read({ mimeType: "multipart/alternative", parts: [part("text/plain", " \n"), html] }),
    ).toMatchObject({ text: "Hi there" });
  });

  it("does not take attached texts or messages for what this one says", () => {
    const got = read({
      mimeType: "multipart/mixed",
      parts: [
        part("text/plain", "mine"),
        part("text/plain", "log", { filename: "log.txt" }),
        { mimeType: "message/rfc822", parts: [part("text/plain", "theirs")] },
      ],
    });
    expect(got.text).toBe("mine");
    expect(got.attachments.map((a) => a.type)).toEqual(["text/plain", "message/rfc822"]);
  });

  it("reads other character sets when the bytes are not UTF-8", () => {
    const latin = {
      mimeType: "text/plain",
      headers: headers({ "Content-Type": 'text/plain; charset="iso-8859-1"' }),
      body: { data: b64(Uint8Array.of(0x63, 0x61, 0x66, 0xe9)) },
    };
    expect(read(latin).text).toBe(`caf${char(0xe9)}`);
    const unknown = { ...latin, headers: headers({ "Content-Type": "text/plain; charset=nope" }) };
    expect(read(unknown).text).toBe(`caf${char(0xfffd)}`);
  });

  it("cuts long texts and says so, never through a character", () => {
    const got = read(part("text/plain", `${"x".repeat(19_999)}${char(0x1f600)}`));
    expect(got.text).toBe("x".repeat(19_999));
    expect(got.text_cut).toBe(true);
    expect(read(part("text/plain", "x".repeat(20_000)))).not.toHaveProperty("text_cut");
    const long = { ...part("text/plain", ""), headers: headers({ Subject: "s".repeat(50_000) }) };
    expect(read(long).subject).toHaveLength(1000);
  });
});

describe("readPeople", () => {
  it.each([
    ["a@x.org, B <b@x.org>", [{ email: "a@x.org" }, { email: "b@x.org", name: "B" }]],
    ['"Q \\"z\\" <no@x.org>" <q@x.org>', [{ email: "q@x.org", name: 'Q "z" <no@x.org>' }]],
    ["a@x.org (work (main), old)", [{ email: "a@x.org" }]],
    [
      "Team: a@x.org, b@x.org;, c@x.org",
      [{ email: "a@x.org" }, { email: "b@x.org" }, { email: "c@x.org" }],
    ],
    ["undisclosed-recipients:;", []],
    ["Nobody, <>, <a b@x.org>, <a@b@c>", []],
    ['"never closed <a@x.org>', []],
  ])("%s", (value, list) => {
    expect(readPeople(value)).toEqual({ list, more: false });
  });

  it("keeps 100 people and says there are more", () => {
    const { list, more } = readPeople(Array.from({ length: 101 }, (_, i) => `p${i}@x.org`).join());
    expect(list).toHaveLength(100);
    expect(more).toBe(true);
  });
});

describe("htmlToText", () => {
  it("keeps the words and the lines", () => {
    const html = `<html><HEAD><title>T</title><style>p > a { }</style></HEAD><body>
      <!-- <p>no</p> --><p>One
      two</p><div>3 < 4 &amp; 5&nbsp;6</div><ul><li>a<li>b</ul>
      <table><tr><td>x</td><td>y</td></tr></table><script>if (a<b) {}</script>end<br/>&bogus;</body>`;
    expect(htmlToText(html)).toBe("One two\n\n3 < 4 & 5 6\n\na\nb\n\nx y\n\nend\n&bogus;");
  });

  it("does not turn written-out markup into markup", () => {
    expect(htmlToText("&lt;b&gt;&amp;lt; &#x41;&#66;&#9999999;")).toBe("<b>&lt; AB&#9999999;");
  });

  it("takes broken markup in its stride, quickly", () => {
    expect(htmlToText("a<!-- never closed")).toBe("a");
    expect(htmlToText("a<b never closed")).toBe("a");
    expect(htmlToText("a<style>b")).toBe("a");
    const began = performance.now();
    for (const piece of ["<", "<!--", "<style>", "</p", "&", "<p>", " "]) {
      htmlToText(piece.repeat(200_000));
    }
    expect(performance.now() - began).toBeLessThan(5000);
  });
});

it("visible drops what a reader cannot see", () => {
  const hidden = [0x200b, 0x202e, 0xe0041, 0xfeff, 0x00, 0xd800].map((c) => char(c)).join("");
  expect(visible(`a${hidden}b\tc\r\nd\re`)).toBe("ab\tc\nd\ne");
});
