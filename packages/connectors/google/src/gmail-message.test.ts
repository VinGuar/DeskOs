import { describe, expect, it } from "vitest";
import { readMessage, toItem } from "./gmail-message.ts";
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
      raw: ["snippet", "text"],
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
      raw: ["snippet", "text"],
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
