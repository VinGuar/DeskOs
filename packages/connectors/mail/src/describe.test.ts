import { describe, expect, it } from "vitest";
import { describeMail } from "./describe.ts";

const mail = {
  source_id: "message:m1",
  kind: "email.message",
  occurred_at: "2026-12-29T08:00:00Z",
  data: {
    id: "m1",
    subject: "Contract renewal",
    from: { email: "sam@example.com", name: "Sam" },
    to: [{ email: "me@example.com" }],
    cc: [],
    bulk: false,
    snippet: "Can we renew",
    text: "Can we renew before January?",
    attachments: [{ name: "terms.pdf", type: "application/pdf" }],
    labels: ["INBOX", "UNREAD", "Label_12"],
  },
  raw: ["snippet", "text"],
};

describe("mail for Ask", () => {
  it("who, when, labels, attachments, the text, and a reply to its id", () => {
    expect(describeMail(mail, { provider: "Gmail", replies: true })).toEqual({
      kind: "email",
      title: "Contract renewal",
      text: [
        "From: Sam <sam@example.com>",
        "To: me@example.com",
        "When: 2026-12-29T08:00:00Z",
        "Mailbox: Gmail",
        "Labels: inbox, unread",
        "Attached: terms.pdf",
        "",
        "Can we renew before January?",
      ].join("\n"),
      reply: { type: "reply", target: "m1" },
    });
  });

  it("no reply to the owner's own or to junk", () => {
    for (const label of ["SENT", "SPAM", "TRASH", "DRAFT"]) {
      const own = { ...mail, data: { ...mail.data, labels: [label] } };
      expect(describeMail(own, { provider: "Gmail", replies: true })).not.toHaveProperty("reply");
    }
  });

  it("no reply where the connector takes none; a handed-over mail says nothing vouches for it", () => {
    const pasted = { ...mail, data: { ...mail.data, manual_source: true } };
    const got = describeMail(pasted, { provider: "Pasted" });
    expect(got).not.toHaveProperty("reply");
    expect(got?.text).toContain("nothing vouches for its sender or date");
  });

  it("falls back to the snippet, and says when the text was purged", () => {
    const { text: _t, ...short } = mail.data;
    expect(describeMail({ ...mail, data: short }, { provider: "Gmail" })?.text).toMatch(
      /Can we renew$/,
    );
    const { snippet: _s, ...none } = short;
    const purged = { ...mail, data: none, purged_at: "2027-04-01T00:00:00Z" };
    expect(describeMail(purged, { provider: "Gmail" })?.text).toContain(
      "deleted after the retention period",
    );
  });
});
