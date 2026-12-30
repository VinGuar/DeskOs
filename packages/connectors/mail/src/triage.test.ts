import { describe, expect, it } from "vitest";
import { triageMail } from "./triage.ts";

const mail = (data: object) => ({
  source_id: "message:m1",
  kind: "email.message",
  data: {
    id: "m1",
    thread_id: "t1",
    subject: "Contract renewal",
    from: { email: "sam@example.com", name: "Sam" },
    to: [{ email: "me@example.com" }],
    cc: [],
    bulk: false,
    snippet: "Can we renew",
    text: "Can we renew before January?\n\nOn Mon, Dec 28, 2026 Ana wrote:\n> Which one do you want then?",
    attachments: [],
    labels: ["INBOX", "UNREAD"],
    ...data,
  },
});

describe("mail for triage", () => {
  it("who asks what, and that nobody else got it", () => {
    expect(triageMail(mail({}))).toEqual({
      thread: "t1",
      sender: { name: "Sam", id: "sam@example.com" },
      ask: "Can we renew before January?",
      signals: ["one_recipient", "question"],
    });
  });

  it("mail to several people, or to a list, is not to one", () => {
    const signals = (data: object) => triageMail(mail({ text: "Done.", ...data }))?.signals;
    expect(signals({ cc: [{ email: "ana@example.com" }] })).toEqual([]);
    expect(signals({ to: [{ email: "a@example.com" }, { email: "b@example.com" }] })).toEqual([]);
    expect(signals({ people_omitted: true })).toEqual([]);
    expect(signals({ bulk: true })).toEqual(["bulk"]);
  });

  it("the question may be in the subject", () => {
    expect(triageMail(mail({ subject: "Lunch on Friday?", text: "Sam" }))?.ask).toBe(
      "Lunch on Friday?",
    );
  });

  it("until when, from the text or else the subject", () => {
    const due = (data: object) => triageMail(mail(data))?.due;
    expect(due({ text: "Please sign it by Friday.", subject: "Due Monday" })).toBe("by Friday");
    expect(due({ text: "See attached.", subject: "Invoice 7, due January 8" })).toBe(
      "due January 8",
    );
    expect(due({ text: "Fine.\n> Please sign it by Friday." })).toBeUndefined();
  });

  it("what it points to, also below the signature, but not from the snippet", () => {
    const links = (data: object) => triageMail(mail(data))?.links;
    const text = "Please look.\n\n-- \nView it: https://example.com/Acme/item/12#note-3";
    expect(links({ text })).toEqual(["https://example.com/acme/item/12"]);
    expect(links({ text, text_cut: true })).toBeUndefined();
    expect(links({ text: "", snippet: "See https://example.com/1 now" })).toBeUndefined();
    expect(links({ text, labels: ["SENT"] })).toBeUndefined();
  });

  it("the owner's own mail is part of the thread and asks nothing", () => {
    for (const labels of [["SENT"], ["SENT", "INBOX"]]) {
      expect(triageMail(mail({ labels }))).toEqual({ thread: "t1", from_me: true, signals: [] });
    }
  });

  it("nothing for mail filed away, deleted, junk, or unsent", () => {
    for (const labels of [[], ["UNREAD"], ["Label_1"], ["INBOX", "SPAM"], ["TRASH"], ["DRAFT"]]) {
      expect(triageMail(mail({ labels }))).toBeNull();
    }
    expect(triageMail({ ...mail({}), data: null })).toBeNull();
  });

  it("mail handed over has no inbox; its thread comes from its headers", () => {
    const handed = { labels: [], manual_source: true, thread_id: undefined };
    const thread = (data: object) => triageMail(mail({ ...handed, ...data }))?.thread;
    expect(triageMail(mail(handed))?.signals).toContain("handed_over");
    expect(thread({ references: ["a@x", "b@x"], in_reply_to: "b@x", message_id: "c@x" })).toBe(
      "a@x",
    );
    expect(thread({ in_reply_to: "b@x", message_id: "c@x" })).toBe("b@x");
    expect(thread({ message_id: "c@x" })).toBe("c@x");
    expect(thread({})).toBe("m1");
  });
});
