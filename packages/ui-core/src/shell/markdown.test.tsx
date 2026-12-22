import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MAX_MARKDOWN_CHARS, Markdown, parseBlocks, splitRow } from "./markdown.tsx";

const md = (text: string) => renderToString(<Markdown text={text} />);

describe("markdown blocks", () => {
  it("finds paragraphs, headings, code, quotes, rules, lists, and tables", () => {
    const blocks = parseBlocks(
      [
        "# Title",
        "",
        "One line",
        "and the next",
        "",
        "```js",
        "const a = 1;",
        "```",
        "",
        "> quoted",
        "",
        "---",
        "",
        "- a",
        "  - b",
        "",
        "3. three",
        "4. four",
        "",
        "| x | y |",
        "|:--|--:|",
        "| 1 | 2 |",
      ].join("\n"),
    );
    expect(blocks.map((b) => b.type)).toEqual([
      "h",
      "p",
      "code",
      "quote",
      "hr",
      "list",
      "list",
      "table",
    ]);
    expect(blocks[0]).toEqual({ type: "h", level: 1, text: "Title" });
    expect(blocks[1]).toEqual({ type: "p", text: "One line\nand the next" });
    expect(blocks[2]).toEqual({ type: "code", lang: "js", text: "const a = 1;" });
    expect(blocks[6]).toMatchObject({ type: "list", ordered: true, start: 3 });
    expect(blocks[7]).toEqual({
      type: "table",
      align: ["left", "right"],
      head: ["x", "y"],
      rows: [["1", "2"]],
    });
  });

  it("splits table rows on pipes that are not escaped", () => {
    expect(splitRow("| a | b \\| c |")).toEqual(["a", "b | c"]);
    expect(splitRow("a|b")).toEqual(["a", "b"]);
  });

  it("keeps an unclosed code fence to the end", () => {
    expect(parseBlocks("```\nopen")).toEqual([{ type: "code", lang: "", text: "open" }]);
  });
});

describe("markdown rendering", () => {
  it("renders inline styles as elements", () => {
    const html = md("**bold** and *em* and `code` and ~~gone~~ and __also__ and _this_");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>em</em>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<del>gone</del>");
    expect(html).toContain("<strong>also</strong>");
    expect(html).toContain("<em>this</em>");
  });

  it("leaves underscores inside words alone", () => {
    expect(md("snake_case_name stays")).toContain("snake_case_name stays");
  });

  it("never turns text into markup", () => {
    const html = md('<script>alert(1)</script> <img src=x onerror="y"> **<b>x</b>**');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("<strong>&lt;b&gt;x&lt;/b&gt;</strong>");
  });

  it("shows links and images as text, not as things to follow", () => {
    const html = md(
      "See [the docs](https://example.test/a) and ![a chart](https://example.test/c.png) and <https://example.test/b>",
    );
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("href=");
    expect(html).not.toContain("<img");
    expect(html).toContain(
      '<span class="dk-md-link" title="https://example.test/a">the docs</span>',
    );
    expect(html).toContain("a chart");
    expect(html).toContain("https://example.test/b");
    // javascript: addresses are text like any other.
    expect(md("[x](javascript:alert(1))")).not.toContain("href");
  });

  it("keeps single line breaks and escapes", () => {
    expect(md("one\ntwo")).toContain("one<br/>two");
    expect(md("\\*not em\\*")).toContain("*not em*");
  });

  it("renders lists, nested lists, headings, quotes, code, and tables", () => {
    const html = md(
      "## Plan\n\n1. first\n2. second\n   - inner\n\n> careful\n\n```\n<raw>\n```\n\n| a | b |\n|---|:-:|\n| 1 | 2 |",
    );
    expect(html).toContain("<h4>Plan</h4>");
    expect(html).toContain("<ol>");
    expect(html).toContain("<ul><li>inner</li></ul>");
    expect(html).toContain("<blockquote>");
    expect(html).toContain('<pre class="dk-md-pre"><code>&lt;raw&gt;</code></pre>');
    expect(html).toContain('<div class="dk-md-table"><table>');
    expect(html).toContain('class="dk-md-center"');
  });

  it("starts an ordered list at its first number", () => {
    expect(md("4. four\n5. five")).toContain('<ol start="4">');
  });

  it("treats unmatched markers as text", () => {
    expect(md("2 * 3 = 6 and a ** b")).toContain("2 * 3 = 6 and a ** b");
    expect(md("`unclosed")).toContain("`unclosed");
  });

  it("shows very long text as written, without parsing it", () => {
    const long = `**${"x".repeat(MAX_MARKDOWN_CHARS)}**`;
    const html = md(long);
    expect(html).toContain("dk-md-plain");
    expect(html).not.toContain("<strong>");
  });

  it("survives deep nesting", () => {
    const deep = `${"> ".repeat(40)}deep`;
    expect(md(deep)).toContain("deep");
    const emphasis = `${"*".repeat(300)}x${"*".repeat(300)}`;
    expect(() => md(emphasis)).not.toThrow();
  });
});
