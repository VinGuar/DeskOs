import { type RawItem, rawItemSchema } from "@deskos/core";
import { describe, expect, it } from "vitest";
import { readDate } from "./date.ts";
import { readMail } from "./mail-file.ts";
import type { MailMessage } from "./message.ts";

const char = String.fromCodePoint;
const E_ACUTE = char(0xe9);
/** A message with the line ends that mail has. */
const mail = (...lines: string[]) => Buffer.from(lines.join("\r\n"), "latin1");
const read = (...lines: string[]): MailMessage => {
  const item = readMail(mail(...lines));
  if (!item || item === "discarded") throw new Error("not a message");
  return rawItemSchema.parse(item).data as MailMessage;
};
const b64 = (text: string) => Buffer.from(text).toString("base64");

describe("readMail", () => {
  it("gives a message in Gmail's shape, marked as a manual source", () => {
    const item = readMail(
      mail(
        "Received: from a.example.com",
        "\tby b.example.com; Wed, 23 Dec 2026 03:52:01 -0500",
        "From: =?utf-8?q?Zo=C3=AB_Lee?= <zoe@example.com>",
        "To: me@example.com,",
        ' "Team, The" <team@example.com>',
        "Subject: Plan",
        " for Monday",
        "Date: Wed, 23 Dec 2026 03:52:00 -0500 (EST)",
        "Message-ID: <1@example.com>",
        "In-Reply-To: <0@example.com>",
        "List-Id: <x.example.com>",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="out"',
        "",
        "For old programs only.",
        "--out",
        "Content-Type: multipart/alternative; boundary=out-in",
        "",
        "--out-in",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "Caf=C3=A9 at =",
        "noon.  ",
        "--out-in",
        "Content-Type: text/html",
        "",
        "<p>other</p>",
        "--out-in--",
        "--out",
        "Content-Type: application/pdf",
        'Content-Disposition: attachment; filename="plan; final.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        "aGVs",
        "bG8=",
        "--out--",
        "ignored",
      ),
    );
    expect(item).toEqual({
      source_id: expect.stringMatching(/^message:[\w-]{43}$/),
      kind: "email.message",
      raw: ["snippet", "text"],
      occurred_at: "2026-12-23T08:52:00.000Z",
      data: {
        id: (item as RawItem).source_id.slice("message:".length),
        labels: [],
        manual_source: true,
        from: { email: "zoe@example.com", name: `Zo${char(0xeb)} Lee` },
        to: [{ email: "me@example.com" }, { email: "team@example.com", name: "Team, The" }],
        cc: [],
        subject: "Plan for Monday",
        message_id: "1@example.com",
        in_reply_to: "0@example.com",
        bulk: true,
        snippet: `Caf${E_ACUTE} at noon.`,
        text: `Caf${E_ACUTE} at noon.`,
        attachments: [{ name: "plan; final.pdf", type: "application/pdf", size: 5 }],
      },
    });
  });

  it("is null for what is not a message", () => {
    for (const text of ["", "hello", "Subject: notes\n\nx", "%PDF-1.7\n\0\0", "From "]) {
      expect(readMail(Buffer.from(text))).toBeNull();
    }
  });

  it("copes with bare line feeds, a lead line, and a missing empty line", () => {
    const text =
      "From a@x.org Wed Dec 23 03:52:00 2026\nFrom: a@x.org\nSubject: s\nno header\nmore";
    expect(readMail(Buffer.from(text))).toMatchObject({
      data: { subject: "s", text: "no header\nmore" },
    });
    expect(readMail(Buffer.from(`${char(0xfeff)}\r\nFrom: a@x.org`))).toMatchObject({
      data: { from: { email: "a@x.org" }, text: "" },
    });
  });

  it("gives the same message the same id, and another that claims its Message-ID one of its own", () => {
    const id = (text: string, ...more: string[]) =>
      read("From: a@x.org", "Message-ID: <1@x.org>", ...more, "", text).id;
    expect(id("hi", "X-Folder: a")).toBe(id("hi\r\n", "X-Folder: b"));
    expect(id("hi")).not.toBe(id("pay here"));
  });

  it("reads text in the character set it names, or in the likely one", () => {
    const text = (type: string, bytes: number[]) =>
      read("From: a@x.org", `Content-Type: ${type}`, "", String.fromCharCode(...bytes)).text;
    expect(text("text/plain; charset=iso-8859-2", [0xb1])).toBe(char(0x105));
    // Japanese in seven bits looks like UTF-8, so the name has to come first.
    const seven = [0x1b, 0x24, 0x42, 0x24, 0x22, 0x1b, 0x28, 0x42];
    expect(text('text/plain; charset="ISO-2022-JP"', seven)).toBe(char(0x3042));
    for (const type of ["text/plain", "text/plain; charset=us-ascii", "text/plain; charset=no"]) {
      expect(text(type, [0xc3, 0xa9])).toBe(E_ACUTE);
      expect(text(type, [0xe9])).toBe(E_ACUTE);
    }
  });

  it("decodes headers: split characters, spaces between words, raw bytes", () => {
    const subject = (value: string) => read("From: a@x.org", `Subject: ${value}`, "").subject;
    expect(subject("=?UTF-8?B?w6k=?= =?utf-8?Q?_x?=\r\n =?utf-8?q?y=C3?= =?utf-8?q?=A9?= z")).toBe(
      `${E_ACUTE} xy${E_ACUTE} z`,
    );
    expect(subject("=?iso-8859-1*en?q?=E9?= =?nope?q?ok?=")).toBe(`${E_ACUTE}ok`);
    expect(subject("a =?utf-8?x?b?= =?broken")).toBe("a =?utf-8?x?b?= =?broken");
    expect(subject("caf\xc3\xa9")).toBe(`caf${E_ACUTE}`);
    expect(subject("caf\xe9")).toBe(`caf${E_ACUTE}`);
  });

  it("an encoded name cannot pass for an address or add people", () => {
    const got = read(
      `From: =?utf-8?b?${b64("boss@example.com")}?= <a@evil.example>`,
      `To: =?utf-8?b?${b64("x@x.org, y@y.org")}?=, =?utf-8?b?${b64("a, <b@x.org>")}?= <c@x.org>`,
      "",
    );
    expect(got.from).toEqual({ email: "a@evil.example", name: "boss@example.com" });
    expect(got.to).toEqual([{ email: "c@x.org", name: "a, <b@x.org>" }]);
  });

  it("reads the names of files in every way they are written", () => {
    const name = (...lines: string[]) =>
      read("From: a@x.org", ...lines, "", "x").attachments.map((a) => a.name);
    const disposition = "Content-Disposition: attachment;";
    expect(name(`${disposition} filename*=UTF-8''caf%C3%A9.txt; filename="x"`)).toEqual([
      `caf${E_ACUTE}.txt`,
    ]);
    expect(
      name(
        disposition,
        " filename*0*=iso-8859-1'en'%E9;",
        ' filename*1="b c";',
        " filename*2=.txt",
      ),
    ).toEqual([`${E_ACUTE}b c.txt`]);
    expect(name(`${disposition} foo; filename="=?utf-8?q?=C3=A9?=.txt"`)).toEqual([
      `${E_ACUTE}.txt`,
    ]);
    expect(name(`${disposition} filename="a\\"b.txt"`)).toEqual(['a"b.txt']);
    expect(name("Content-Type: text/plain; name=a.txt")).toEqual(["a.txt"]);
    expect(name(disposition)).toEqual([""]);
    expect(name("Content-Type: image/png")).toEqual([""]);
    expect(name("Content-Type: nonsense")).toEqual([]);
  });

  it("does not take an attached message for this one, and gives sizes", () => {
    const got = read(
      "From: a@x.org",
      "Content-Type: multipart/mixed; boundary=b",
      "",
      "--b",
      "",
      "mine",
      "--b",
      "Content-Type: message/rfc822",
      "",
      "From: c@x.org",
      "",
      "theirs",
      "--b",
      "Content-Type: text/csv",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "a=2Cb",
      "--b--",
    );
    expect(got.text).toBe("mine");
    expect(got.attachments).toEqual([
      { name: "", type: "message/rfc822", size: 23 },
      { name: "", type: "text/csv", size: 3 },
    ]);
  });

  it("keeps what it can of a message that is cut off or has no parts", () => {
    const head = ["From: a@x.org", "Content-Type: multipart/mixed; boundary=b", ""];
    expect(read(...head, "--b", "", "half").text).toBe("half");
    expect(read(...head, "no parts").text).toBe("no parts");
    expect(read("From: a@x.org", "Content-Type: multipart/mixed", "", "bare").text).toBe("bare");
  });

  it("takes hostile messages in its stride, quickly", () => {
    const began = performance.now();
    const from = "From: a@x.org\n";
    const multi = `${from}Content-Type: multipart/mixed; boundary=b\n\n`;
    const nested = Array.from(
      { length: 200 },
      (_, i) => `Content-Type: multipart/mixed; boundary=b${i}\n\n--b${i}\n`,
    ).join("");
    const hostile = [
      multi + "--b\n".repeat(500_000),
      multi + "--b\n\n".repeat(400_000),
      multi + "--bx".repeat(400_000),
      from + nested + "x".repeat(1_000_000),
      `${from}Subject: ${"=?a?q?".repeat(200_000)}`,
      `${from}Subject: ${"=?a?q?b?= ".repeat(200_000)}`,
      `${from}Subject: a\n${" a\n".repeat(500_000)}`,
      `${from}Content-Type: text/plain; ${"a=b;".repeat(400_000)}`,
      `${from}Content-Type: text/plain; ${'a="'.repeat(400_000)}`,
      `${from}Content-Transfer-Encoding: quoted-printable\n\n${" ".repeat(2_000_000)}x`,
      `${from}Content-Transfer-Encoding: quoted-printable\n\n${"=\n".repeat(1_000_000)}`,
      "a:\n".repeat(500_000) + from,
    ];
    for (const text of hostile) readMail(Buffer.from(text));
    expect(performance.now() - began).toBeLessThan(15_000);
  });
});

describe("readDate", () => {
  it.each([
    ["Wed, 23 Dec 2026 03:52:07 -0500", "2026-12-23T08:52:07.000Z"],
    ["23 Dec 26 3:52 EST", "2026-12-23T08:52:00.000Z"],
    ["Fri, 1 Jan 99 00:00:60 +0530", "1998-12-31T18:30:59.000Z"],
    ["1 January 2026 10:00 GMT", "2026-01-01T10:00:00.000Z"],
    ["1 Jan 2026 10:00", "2026-01-01T10:00:00.000Z"],
    ["31 Feb 2026 10:00 +0000", null],
    ["1 Foo 2026 10:00 +0000", null],
    ["1 Jan 2026 25:00 +0000", null],
    ["1 Jan 1900 10:00 +0000", null],
    ["31 Dec 9999 23:00 -0500", null],
    ["soon", null],
  ])("%s", (header, at) => {
    expect(readDate(header)).toBe(at);
  });
});
