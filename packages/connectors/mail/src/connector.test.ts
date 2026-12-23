import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { type FetchPage, fetchPageSchema } from "@deskos/core";
import { FakeClock, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { MailFilesConnector, type MailFilesConnectorOptions, openFile } from "./connector.ts";
import { MAX_MAIL_BYTES } from "./mbox.ts";
import type { MailMessage } from "./message.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup(opts: Pick<MailFilesConnectorOptions, "limits" | "open"> = {}) {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  const clock = new FakeClock();
  const folder = path.join(t.dir, "mail");
  const stateDir = path.join(t.dir, "state");
  mkdirSync(folder);
  const make = () => new MailFilesConnector({ id: "mail", folder, stateDir, clock, ...opts });
  let connector = make();
  let cursor: string | null = null;
  const signal = new AbortController().signal;
  const fetchFrom = async (from: string | null): Promise<FetchPage> =>
    fetchPageSchema.parse(await connector.fetchSince(from, signal));
  /** `ago` is minutes before now. */
  const touch = (file: string, ago: number) => {
    const time = new Date(clock.now() - ago * 60_000);
    utimesSync(path.join(folder, file), time, time);
  };
  return {
    dir: t.dir,
    clock,
    folder,
    stateDir,
    fetchFrom,
    touch,
    health: () => connector.health(signal),
    restart: () => {
      connector = make();
    },
    write(file: string, contents: string | Buffer, ago = 60) {
      const full = path.join(folder, file);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, contents);
      touch(file, ago);
    },
    append(file: string, contents: string, ago = 30) {
      appendFileSync(path.join(folder, file), contents);
      touch(file, ago);
    },
    remove: (file: string) => rmSync(path.join(folder, file), { recursive: true }),
    /** One call, going on from the last. */
    async next() {
      const page = await fetchFrom(cursor);
      cursor = page.next;
      return page;
    },
  };
}

const eml = (subject: string, headers = "") =>
  `${headers}From: sam@example.com\nSubject: ${subject}\n\nHello.\n`;
const boxed = (subject: string, headers = "") =>
  `From sam@example.com Wed Dec 23 03:52:00 2026\n${eml(subject, headers)}\n`;
const box = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => boxed(`${from + i}`)).join("");
const subjects = (page: FetchPage) => page.items.map((i) => (i.data as MailMessage).subject);

describe("MailFilesConnector", () => {
  it("hands over single messages and mailboxes once, then only what is new", async () => {
    const s = setup();
    s.write("box.MBOX", box(0, 2), 1);
    s.write("Apple.mbox/mbox", boxed("apple"), 2);
    s.write("deep/old.eml", eml("old"), 4);
    s.write("new.EML", eml("new"), 3);
    const first = await s.next();
    expect(subjects(first)).toEqual(["new", "old", "0", "1", "apple"]);
    expect(first.more).toBe(false);
    expect(first.items[0]).toMatchObject({
      source_id: expect.stringMatching(/^message:[\w-]{43}$/),
      kind: "email.message",
      data: { manual_source: true },
    });
    expect(await s.health()).toEqual({ status: "ok" });
    expect(await s.next()).toMatchObject({ items: [], more: false });
    s.write("later.eml", eml("later"));
    expect(subjects(await s.next())).toEqual(["later"]);
  });

  it("says when there is nothing, and leaves other files alone", async () => {
    const s = setup();
    for (const file of ["Inbox", "a.txt", "a.msf", ".hidden.eml", "xmbox"]) s.write(file, eml("x"));
    expect((await s.next()).items).toEqual([]);
    expect(await s.health()).toEqual({
      status: "ok",
      message: "no mail files in the folder yet (.eml, .mbox)",
    });
  });

  it("goes through a large mailbox over calls, single messages first", async () => {
    const s = setup();
    s.write("big.mbox", box(0, 250), 1);
    const first = await s.next();
    s.write("one.eml", eml("one"), 50);
    s.restart();
    const pages = [first, await s.next(), await s.next()];
    expect(pages.map((p) => [p.items.length, p.more])).toEqual([
      [100, true],
      [100, true],
      [51, false],
    ]);
    expect(subjects(pages[1] as FetchPage)[0]).toBe("one");
    const all = pages.flatMap(subjects).filter((it) => it !== "one");
    expect(all).toEqual(Array.from({ length: 250 }, (_, i) => `${i}`));
    expect((await s.next()).items).toEqual([]);
  });

  it("a mailbox that ends where a call does is finished", async () => {
    const s = setup();
    s.write("box.mbox", box(0, 100));
    expect(await s.next()).toMatchObject({ more: false });
    s.append("box.mbox", boxed("100"));
    expect(subjects(await s.next())).toEqual(["99", "100"]);
  });

  it("a mailbox that grew goes on at its last message, which may have been cut off", async () => {
    const s = setup();
    const whole = box(0, 4);
    const cut = whole.length - 4;
    s.write("box.mbox", whole.slice(0, cut));
    expect(subjects(await s.next())).toEqual(["0", "1", "2", "3"]);
    s.append("box.mbox", whole.slice(cut) + boxed("4"));
    const page = await s.next();
    expect(subjects(page)).toEqual(["3", "4"]);
    expect(page.items[0]).toMatchObject({ data: { text: "Hello." } });
  });

  it("starts a mailbox over when it was written anew, with the same ids", async () => {
    const s = setup();
    s.write("box.mbox", box(0, 3));
    const first = await s.next();
    s.write("box.mbox", boxed("before") + box(0, 3), 20);
    const again = await s.next();
    expect(subjects(again)).toEqual(["before", "0", "1", "2"]);
    expect(again.items.slice(1).map((i) => i.source_id)).toEqual(
      first.items.map((i) => i.source_id),
    );
    s.write("box.mbox", boxed("x"), 10);
    expect(subjects(await s.next())).toEqual(["x"]);
  });

  it("a file that is taken away deletes nothing", async () => {
    const s = setup();
    s.write("a.eml", eml("a"));
    s.write("box.mbox", box(0, 2));
    await s.next();
    s.remove("a.eml");
    s.remove("box.mbox");
    expect(await s.next()).toMatchObject({ items: [], more: false });
  });

  it("waits until a file is no longer being copied", async () => {
    const s = setup();
    s.write("a.eml", eml("a"), 0);
    expect(await s.next()).toMatchObject({ items: [], more: false });
    await s.clock.tick(10_000);
    expect(subjects(await s.next())).toEqual(["a"]);
    // A clock that was wrong keeps nothing out.
    s.write("b.eml", eml("b"), -600);
    expect(subjects(await s.next())).toEqual(["b"]);
  });

  it("leaves out what the owner had thrown away", async () => {
    const s = setup();
    const labels = (text: string) => `X-Gmail-Labels: ${text}\n`;
    s.write(
      "box.mbox",
      boxed("spam", labels("Spam,Unread")) +
        boxed("trash", labels("=?UTF-8?Q?Caf=C3=A9,Trash?=")) +
        boxed("kept", labels("Inbox,Trash talk")) +
        boxed("deleted", "X-Mozilla-Status: 0009\n") +
        boxed("read", "X-Mozilla-Status: 0001\n"),
    );
    s.write("gone.eml", eml("gone", labels("Bin")));
    expect(subjects(await s.next())).toEqual(["kept", "read"]);
    expect(await s.health()).toEqual({ status: "ok" });
  });

  it("counts what is no mail or too large, until it is gone", async () => {
    const s = setup();
    s.write("no.eml", "nothing");
    s.write("no.mbox", "nothing");
    s.write("huge.eml", Buffer.alloc(MAX_MAIL_BYTES + 1, "x"));
    expect(await s.next()).toMatchObject({ items: [], more: false });
    expect(await s.health()).toEqual({
      status: "degraded",
      message: "files without mail in them: 2; messages that are too large: 1",
    });
    s.write("no.eml", eml("now it is"), 5);
    expect(subjects(await s.next())).toEqual(["now it is"]);
    s.remove("no.mbox");
    s.remove("huge.eml");
    expect(await s.health()).toEqual({ status: "ok" });
  });

  it("a file that cannot be read holds nothing up and comes later", async () => {
    let locked = true;
    const s = setup({
      open: async (root, file) => {
        if (locked && file === "locked.eml") throw new Error("locked");
        return openFile(root, file);
      },
    });
    s.write("locked.eml", eml("locked"), 1);
    s.write("a.eml", eml("a"), 2);
    const page = await s.next();
    expect(subjects(page)).toEqual(["a"]);
    expect(page.more).toBe(false);
    expect(await s.health()).toEqual({
      status: "degraded",
      message: "files that could not be read: 1",
    });
    locked = false;
    expect(subjects(await s.next())).toEqual(["locked"]);
    expect(await s.health()).toEqual({ status: "ok" });
  });

  it("stops waiting for a file that hangs, which goes last from then on", async () => {
    let hanging = 0;
    const s = setup({
      open: async (root, file) => {
        if (file !== "cloud.eml") return openFile(root, file);
        hanging++;
        return new Promise<never>(() => {});
      },
    });
    s.write("cloud.eml", eml("cloud"), 1);
    s.write("a.eml", eml("a"), 2);
    const page = s.next();
    await expect.poll(() => hanging, { timeout: 10_000 }).toBe(1);
    await s.clock.tick(30_000);
    expect(await page).toMatchObject({ items: [], more: true });
    const rest = s.next();
    await expect.poll(() => hanging, { timeout: 10_000 }).toBe(2);
    await s.clock.tick(30_000);
    const got = await rest;
    expect(subjects(got)).toEqual(["a"]);
    expect(got.more).toBe(false);
  });

  it("gives the same again to a caller that lost the answer, also after a restart", async () => {
    const s = setup();
    s.write("box.mbox", box(0, 150));
    const { next } = await s.next();
    const expected = Array.from({ length: 50 }, (_, i) => `${100 + i}`);
    expect(subjects(await s.fetchFrom(next))).toEqual(expected);
    s.restart();
    expect(subjects(await s.fetchFrom(next))).toEqual(expected);
  });

  it("starts over when its memory or the cursor is damaged, and remembers no mail", async () => {
    const s = setup();
    s.write("a.eml", eml("quiet"));
    await s.next();
    const [file = ""] = readdirSync(s.stateDir);
    expect(readFileSync(path.join(s.stateDir, file), "utf8")).not.toContain("quiet");
    writeFileSync(path.join(s.stateDir, file), "{");
    expect(subjects(await s.next())).toEqual(["quiet"]);
    expect(subjects(await s.fetchFrom("nonsense"))).toEqual(["quiet"]);
  });

  it("a folder that is away is an error and forgets nothing", async () => {
    const s = setup();
    s.write("a.eml", eml("a"));
    await s.next();
    const away = path.join(s.dir, "away");
    renameSync(s.folder, away);
    await expect(s.next()).rejects.toThrow("the folder is not there");
    await expect(s.health()).rejects.toThrow("the folder is not there");
    renameSync(away, s.folder);
    expect((await s.next()).items).toEqual([]);
  });

  it("follows only so many files", async () => {
    const s = setup({ limits: { files: 1, entries: 100 } });
    s.write("a.eml", eml("a"));
    s.write("b.eml", eml("b"));
    expect(subjects(await s.next())).toEqual(["a"]);
    expect(await s.health()).toEqual({
      status: "degraded",
      message: "the folder holds too much: only 1 files are followed",
    });
  });

  it("changes nothing in the folder and stops when the caller does", async () => {
    const s = setup();
    s.write("box.mbox", box(0, 2));
    const before = statSync(path.join(s.folder, "box.mbox")).mtimeMs;
    const connector = new MailFilesConnector({ id: "x", folder: s.folder, stateDir: s.stateDir });
    await expect(connector.fetchSince(null, AbortSignal.abort())).rejects.toThrow();
    expect(() => readdirSync(s.stateDir)).toThrow();
    await s.next();
    expect(readdirSync(s.folder)).toEqual(["box.mbox"]);
    expect(statSync(path.join(s.folder, "box.mbox")).mtimeMs).toBe(before);
  });
});
