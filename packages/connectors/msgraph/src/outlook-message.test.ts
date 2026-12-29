import { describe, expect, it } from "vitest";
import { toItem } from "./outlook-message.ts";
import { type GraphMessage, messageSchema } from "./schemas.ts";

const places = { inbox: "f1", sent: "f2" };
const person = (address: string | null, name: string | null = null) => ({
  emailAddress: { address, name },
});
const item = (fields: object, attachments: Parameters<typeof toItem>[1] = []) =>
  toItem(messageSchema.parse({ id: "m1", ...fields }) as GraphMessage, attachments, places);

describe("toItem", () => {
  it("reads a message into the shape all mail has", () => {
    const got = item(
      {
        parentFolderId: "f1",
        conversationId: "c1",
        internetMessageId: "<a@example.com>",
        internetMessageHeaders: [
          { name: "References", value: "<x@example.com> <y@example.com>" },
          { name: "In-Reply-To", value: "<y@example.com>" },
          { name: "List-Unsubscribe", value: "<https://example.com/u>" },
          { name: "From", value: "someone@evil.example" },
          { name: null, value: null },
        ],
        subject: "Plan\u200b\nfor today",
        from: person("dana@example.com", "Dana"),
        toRecipients: [person("me@example.com"), person("me2@example.com", "Lee, Kim")],
        ccRecipients: [person("cc@example.com")],
        replyTo: [person("reply@example.com")],
        receivedDateTime: "2026-12-01T10:00:00Z",
        isRead: false,
        bodyPreview: "Hello",
        body: { contentType: "text", content: "Hello\r\n\r\n\r\n\r\nthere  " },
      },
      [{ name: "plan.txt", contentType: "text/plain", size: 4 }, { name: null }],
    );
    expect(got).toEqual({
      source_id: "message:m1",
      kind: "email.message",
      raw: ["snippet", "text"],
      occurred_at: "2026-12-01T10:00:00.000Z",
      data: {
        id: "m1",
        thread_id: "c1",
        labels: ["INBOX", "UNREAD"],
        subject: "Plan for today",
        from: { email: "dana@example.com", name: "Dana" },
        reply_to: [{ email: "reply@example.com" }],
        to: [{ email: "me@example.com" }, { email: "me2@example.com", name: "Lee, Kim" }],
        cc: [{ email: "cc@example.com" }],
        message_id: "a@example.com",
        in_reply_to: "y@example.com",
        references: ["x@example.com", "y@example.com"],
        bulk: true,
        snippet: "Hello",
        text: "Hello\n\nthere",
        attachments: [
          { name: "plan.txt", type: "text/plain", size: 4 },
          { name: "", type: "" },
        ],
      },
    });
  });

  it("copes with a message that says nothing", () => {
    const empty = { labels: [], subject: "", to: [], cc: [], bulk: false, snippet: "", text: "" };
    expect(item({}).data).toEqual({ id: "m1", ...empty, attachments: [] });
    const nothing = { from: null, body: null, subject: null, toRecipients: null, isRead: null };
    expect(item({ ...nothing, receivedDateTime: "soon" })).toEqual({
      source_id: "message:m1",
      kind: "email.message",
      raw: ["snippet", "text"],
      data: { id: "m1", ...empty, attachments: [] },
    });
  });

  it("turns HTML into text", () => {
    const body = { contentType: "HTML", content: "<p>Hi <b>Dana</b></p><script>x()</script>" };
    expect(item({ body }).data).toMatchObject({ text: "Hi Dana", snippet: "Hi Dana" });
  });

  it("does not let a name pass for an address", () => {
    const got = item({
      from: person("dana@example.com", '"boss@example.com" <boss@example.com>'),
      toRecipients: [person(null, "a@example.com"), person("no address", "X"), null],
    });
    expect(got.data).toMatchObject({
      from: { email: "dana@example.com", name: '"boss@example.com" <boss@example.com>' },
      to: [],
    });
  });

  it("says when there are more people than it keeps", () => {
    const many = Array.from({ length: 101 }, (_, i) => person(`p${i}@example.com`));
    const data = item({ toRecipients: many }).data as { to: unknown[]; people_omitted?: true };
    expect(data.to).toHaveLength(100);
    expect(data.people_omitted).toBe(true);
  });
});
