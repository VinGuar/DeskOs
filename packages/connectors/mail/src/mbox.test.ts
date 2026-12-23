import { describe, expect, it } from "vitest";
import { type FoundMail, readMbox } from "./mbox.ts";

async function* inChunks(bytes: Buffer, size: number) {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}
async function all(text: string, opts: { size?: number; at?: number; maxBytes?: number } = {}) {
  const { size = 65_536, ...rest } = opts;
  const bytes = Buffer.from(text, "latin1").subarray(opts.at ?? 0);
  const found: FoundMail[] = [];
  for await (const mail of readMbox(inChunks(bytes, size), rest)) found.push(mail);
  return found;
}
const texts = (found: FoundMail[]) => found.map((m) => m.bytes?.toString("latin1") ?? null);

const LEAD = "From a@x.org Wed Dec 23 03:52:00 2026\n";
const ONE = `${LEAD}Subject: 1\n\nFrom here on\n>From now\n>>From then\n> From afar\n\n`;
const TWO = `From 17@xxx Tue Dec  1 10:00:00 +0000 2026\r\nSubject: 2\r\n\r\nFrom 10:30 in 2026\r\n\r\n`;
const THREE = "From \nSubject: 3\n\nlast, no line end";

describe("readMbox", () => {
  it("finds the messages, whatever the chunks, and undoes the marks", async () => {
    const whole = await all(ONE + TWO + THREE);
    expect(texts(whole)).toEqual([
      `${LEAD}Subject: 1\n\nFrom here on\nFrom now\n>From then\n> From afar\n\n`,
      TWO,
      THREE,
    ]);
    for (const size of [1, 2, 7, 64, 201]) {
      expect(await all(ONE + TWO + THREE, { size })).toEqual(whole);
    }
  });

  it("says where each one is, so reading can go on from there", async () => {
    const text = ONE + TWO + THREE;
    const whole = await all(text);
    expect(whole.map((m) => [m.start, m.end])).toEqual([
      [0, ONE.length],
      [ONE.length, ONE.length + TWO.length],
      [ONE.length + TWO.length, text.length],
    ]);
    expect(await all(text, { at: whole[0]?.end ?? 0 })).toEqual(whole.slice(1));
  });

  it("needs an empty line before a message", async () => {
    expect(await all(`${LEAD}Subject: 1\n\nquote:\n${LEAD}x\n`)).toHaveLength(1);
  });

  it("finds nothing in other files and skips what stands before", async () => {
    expect(await all("")).toEqual([]);
    expect(await all("Subject: 1\n\nhello\n")).toEqual([]);
    expect(await all(`junk\n\n${LEAD}Subject: 1\n`)).toMatchObject([{ start: 6 }]);
  });

  it("goes past a message that is too large, without keeping it", async () => {
    const large = `${LEAD}\n${"x".repeat(5000)}\n\n`;
    const found = await all(large + TWO, { maxBytes: 1000, size: 100 });
    expect(texts(found)).toEqual([null, TWO]);
    expect(found[1]?.start).toBe(large.length);
  });

  it("is quick with very long and very short lines", async () => {
    const began = performance.now();
    await all(LEAD + "x".repeat(20_000_000));
    await all(LEAD + "\n".repeat(3_000_000));
    expect(performance.now() - began).toBeLessThan(15_000);
  });
});
