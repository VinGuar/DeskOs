import { describe, expect, it } from "vitest";
import { composeMail, isPlainAddress, type MailToSend } from "./compose.ts";

const base: MailToSend = {
  from: "me@example.com",
  to: ["ann@example.com"],
  subject: "Re: Lunch",
  text: "Yes.\n\nSee you \u{1f44b}",
  date: new Date("2026-12-23T14:00:00Z"),
};
const compose = (change: Partial<MailToSend> = {}) => composeMail({ ...base, ...change });
const header = (mail: string) => mail.slice(0, mail.indexOf("\r\n\r\n")).split("\r\n");

describe("composeMail", () => {
  it("writes a plain message, with the ids of those before it", () => {
    const answers = { message_id: "c@x", in_reply_to: "b@x", references: ["a@x", "b@x"] };
    const mail = compose({ to: ["ann@example.com", "bob@example.com"], answers });
    expect(header(mail)).toEqual([
      "From: me@example.com",
      "To: ann@example.com,",
      " bob@example.com",
      "Subject: Re: Lunch",
      "Date: Wed, 23 Dec 2026 14:00:00 +0000",
      "In-Reply-To: <c@x>",
      "References: <a@x>",
      " <b@x>",
      " <c@x>",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
    ]);
    const body = mail.slice(mail.indexOf("\r\n\r\n") + 4);
    expect(Buffer.from(body, "base64").toString()).toBe("Yes.\r\n\r\nSee you \u{1f44b}");
  });

  it("falls back on the message before, and leaves out ids that could break a header", () => {
    const refs = (answers: object) =>
      header(compose({ answers })).filter((l) => /^(In-Reply|Ref| <)/.test(l));
    expect(refs({ message_id: "b@x", in_reply_to: "a@x" })).toEqual([
      "In-Reply-To: <b@x>",
      "References: <a@x>",
      " <b@x>",
    ]);
    expect(refs({ message_id: "b@x", references: ["a\r\nBcc: x@y", "\u00e9@x"] })).toEqual([
      "In-Reply-To: <b@x>",
      "References: <b@x>",
    ]);
    expect(refs({ message_id: "b\r\n@x" })).toEqual([]);
    expect(refs({})).toEqual([]);
  });

  it.each([
    ["accents", "Re: Caf\u00e9"],
    ["a long one", `Re: ${"\u{1f44b}\u00e9 word ".repeat(40)}`.trim()],
    ["what looks encoded", "Re: =?UTF-8?Q?Boss?="],
    ["line breaks", "Re: a\r\nBcc: x@example.com"],
  ])("keeps a subject with %s in its header, in short lines", (_name, subject) => {
    const mail = compose({ subject });
    const lines = header(mail);
    expect(mail).toMatch(/^[\x20-\x7e\r\n]*$/);
    expect(lines.every((l) => l.length <= 85)).toBe(true);
    expect(lines.some((l) => l.startsWith("Bcc"))).toBe(false);
    const words = [...mail.matchAll(/=\?UTF-8\?B\?([^?]*)\?=/g)];
    expect(words.map((w) => Buffer.from(w[1] ?? "", "base64").toString()).join("")).toBe(subject);
  });

  it("leaves the sender to the service when it is not known", () => {
    const { from: _, ...rest } = base;
    expect(header(composeMail(rest))).toEqual(header(compose()).slice(1));
  });

  it("wraps a long text", () => {
    const lines = compose({ text: "a".repeat(5000) }).split("\r\n");
    expect(Math.max(...lines.map((l) => l.length))).toBe(76);
  });

  it.each(["a@b\r\nBcc: c@d", "a b@c.d", "a@b,c@d", "<a@b>", "\u00e9@x.y", "a@b..c", "a", ""])(
    "refuses the address %j",
    (address) => {
      expect(isPlainAddress(address)).toBe(false);
      expect(() => compose({ to: [address] })).toThrow(/not a plain/);
      expect(() => compose({ from: address })).toThrow(/not a plain/);
    },
  );
});
