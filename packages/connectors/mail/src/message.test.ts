import { visibleText as visible } from "@deskos/core";
import { describe, expect, it } from "vitest";
import { htmlToText } from "./html.ts";
import { readPeople } from "./message.ts";

const char = String.fromCodePoint;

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
