import { Fragment, type ReactNode, useMemo } from "react";

/**
 * A small Markdown renderer for answers, agent messages, summaries,
 * instructions, and notes. It builds React elements only, never HTML
 * strings, so text from a model or an agent can never become markup or run
 * script: tags show as written. Links show as their text with the address in
 * a tooltip, and are not followed; images show as their description. Single
 * line breaks are kept, since chat text uses them on purpose.
 */

/** Renders a citation such as `[S1]` or `[S1, S3]`; null keeps it as written. */
export type CitationRenderer = (refs: readonly string[], key: string) => ReactNode | null;

/** Above this size text is shown as written: parsing it would slow the page. */
export const MAX_MARKDOWN_CHARS = 100_000;
/** How far an emphasis or code span may reach before it counts as plain text. */
const MAX_SPAN = 1000;
const MAX_DEPTH = 8;

export type Align = "left" | "center" | "right" | null;

export type Block =
  | { type: "p"; text: string }
  | { type: "h"; level: number; text: string }
  | { type: "code"; lang: string; text: string }
  | { type: "quote"; blocks: Block[] }
  | { type: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { type: "table"; align: Align[]; head: string[]; rows: string[][] }
  | { type: "hr" };

export interface ListItem {
  text: string;
  children: Block[];
}

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const LIST = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const TABLE_SEP = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isFenceClose(line: string, mark: string): boolean {
  const t = line.trim();
  const ch = mark.charAt(0);
  return t.length >= mark.length && t === ch.repeat(t.length);
}

/** Cells of a table row, split on pipes that are not escaped. */
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let k = 0; k < s.length; k++) {
    const c = s.charAt(k);
    if (c === "\\" && s.charAt(k + 1) === "|") {
      cur += "|";
      k++;
    } else if (c === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableStart(lines: readonly string[], i: number): boolean {
  const head = lines[i];
  const sep = lines[i + 1];
  if (head === undefined || sep === undefined) return false;
  if (!head.includes("|") || !sep.includes("-") || !TABLE_SEP.test(sep)) return false;
  const cols = splitRow(head).length;
  if (!sep.includes("|") && cols < 2) return false;
  return splitRow(sep).length === cols;
}

function startsBlock(lines: readonly string[], i: number): boolean {
  const l = lines[i] ?? "";
  return (
    FENCE.test(l) ||
    HEADING.test(l) ||
    HR.test(l) ||
    QUOTE.test(l) ||
    LIST.test(l) ||
    isTableStart(lines, i)
  );
}

function dedent(lines: readonly string[]): string[] {
  const widths = lines.filter((l) => l.trim() !== "").map(indentOf);
  const cut = widths.length > 0 ? Math.min(...widths) : 0;
  return lines.map((l) => l.slice(Math.min(cut, indentOf(l))));
}

/** Markdown text as blocks. Exported for tests. */
export function parseBlocks(text: string): Block[] {
  return parseLines(text.replace(/\r\n?/g, "\n").split("\n"));
}

function parseLines(lines: readonly string[]): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1] ?? "```";
      const body: string[] = [];
      i++;
      while (i < lines.length && !isFenceClose(lines[i] ?? "", mark)) {
        body.push(lines[i] ?? "");
        i++;
      }
      i++;
      blocks.push({ type: "code", lang: fence[2] ?? "", text: body.join("\n") });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      blocks.push({ type: "h", level: (h[1] ?? "#").length, text: h[2] ?? "" });
      i++;
      continue;
    }
    if (HR.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? "")) {
        inner.push((lines[i] ?? "").replace(QUOTE, ""));
        i++;
      }
      blocks.push({ type: "quote", blocks: parseLines(inner) });
      continue;
    }
    if (isTableStart(lines, i)) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1] ?? "").map((c): Align => {
        const left = c.startsWith(":");
        const right = c.endsWith(":");
        return left && right ? "center" : right ? "right" : left ? "left" : null;
      });
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && (lines[i] ?? "").trim() !== "" && (lines[i] ?? "").includes("|")) {
        const cells = splitRow(lines[i] ?? "");
        rows.push(head.map((_, k) => cells[k] ?? ""));
        i++;
      }
      blocks.push({ type: "table", align, head, rows });
      continue;
    }
    if (LIST.test(line)) {
      const r = parseList(lines, i);
      blocks.push(r.block);
      i = r.next;
      continue;
    }
    const para = [line.trim()];
    i++;
    while (i < lines.length && (lines[i] ?? "").trim() !== "" && !startsBlock(lines, i)) {
      para.push((lines[i] ?? "").trim());
      i++;
    }
    blocks.push({ type: "p", text: para.join("\n") });
  }
  return blocks;
}

function parseList(lines: readonly string[], start: number): { block: Block; next: number } {
  const first = LIST.exec(lines[start] ?? "") as RegExpExecArray;
  const indent = (first[1] ?? "").length;
  const ordered = /\d/.test(first[2] ?? "");
  const startNum = ordered ? Number.parseInt(first[2] ?? "1", 10) : 1;
  const items: { lines: string[]; sub: string[] }[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const m = LIST.exec(line);
    if (m && (m[1] ?? "").length === indent) {
      if (/\d/.test(m[2] ?? "") !== ordered) break;
      items.push({ lines: [m[3] ?? ""], sub: [] });
      i++;
      continue;
    }
    const last = items.at(-1);
    if (!last) break;
    if (line.trim() === "") {
      // A blank line: the list goes on only if what follows belongs to it.
      let k = i + 1;
      while (k < lines.length && (lines[k] ?? "").trim() === "") k++;
      const next = lines[k];
      if (next === undefined) break;
      const nm = LIST.exec(next);
      if (nm && (nm[1] ?? "").length === indent && /\d/.test(nm[2] ?? "") === ordered) {
        i = k;
        continue;
      }
      if (indentOf(next) > indent) {
        last.sub.push("");
        i = k;
        continue;
      }
      break;
    }
    if (indentOf(line) > indent) {
      last.sub.push(line);
      i++;
      continue;
    }
    if (startsBlock(lines, i)) break;
    if (last.sub.length > 0) last.sub.push(line);
    else last.lines.push(line.trim());
    i++;
  }
  return {
    block: {
      type: "list",
      ordered,
      start: startNum,
      items: items.map((it) => ({
        text: it.lines.join("\n"),
        children: it.sub.length > 0 ? parseLines(dedent(it.sub)) : [],
      })),
    },
    next: i,
  };
}

const ESCAPABLE = "\\`*_{}[]()#+-.!|~>";
const CITE_AT = /\[(S\d{1,3}(?:\s*,\s*S\d{1,3})*)\]/y;
const LINK_AT = /\[([^\]\n]{1,500})\]\(([^()\s]{1,2000})(?:\s+"[^"\n]*")?\)/y;
const IMAGE_AT = /!\[([^\]\n]{0,500})\]\(([^()\s]{1,2000})(?:\s+"[^"\n]*")?\)/y;
const AUTOLINK_AT = /<((?:https?|mailto):[^\s<>]{1,2000})>/y;

interface InlineContext {
  cite: CitationRenderer | undefined;
}

function sticky(re: RegExp, text: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(text);
}

/** Where an emphasis span that opens before `from` closes, or -1. */
function findClose(text: string, from: number, delim: string): number {
  const ch = delim.charAt(0);
  if (from >= text.length || /\s/.test(text.charAt(from))) return -1;
  const limit = Math.min(text.length, from + MAX_SPAN);
  let j = text.indexOf(delim, from);
  while (j !== -1 && j < limit) {
    const before = text.charAt(j - 1);
    const after = text.charAt(j + delim.length);
    const closes =
      j > from &&
      !/\s/.test(before) &&
      (delim.length > 1 || (after !== ch && before !== ch)) &&
      !(ch === "_" && /[A-Za-z0-9]/.test(after));
    if (closes) return j;
    j = text.indexOf(delim, j + 1);
  }
  return -1;
}

function findCodeClose(text: string, from: number, run: number): number {
  const fence = "`".repeat(run);
  const limit = Math.min(text.length, from + MAX_SPAN * 4);
  let j = text.indexOf(fence, from);
  while (j !== -1 && j < limit) {
    if (text.charAt(j + run) !== "`" && text.charAt(j - 1) !== "`") return j;
    j = text.indexOf(fence, j + run);
  }
  return -1;
}

function inline(text: string, ctx: InlineContext, prefix: string, depth = 0): ReactNode[] {
  if (depth > MAX_DEPTH) return [text];
  const out: ReactNode[] = [];
  let buf = "";
  let n = 0;
  const key = () => `${prefix}.${n++}`;
  // Text next to text joins into one node, so a citation left as written
  // reads as one run of text.
  const pushText = (piece: string) => {
    const last = out.length - 1;
    if (last >= 0 && typeof out[last] === "string") out[last] = `${out[last] as string}${piece}`;
    else out.push(piece);
  };
  const flush = () => {
    if (buf.length === 0) return;
    const pieces = buf.split("\n");
    pieces.forEach((piece, idx) => {
      if (idx > 0) out.push(<br key={key()} />);
      if (piece.length > 0) pushText(piece);
    });
    buf = "";
  };
  const nested = (s: string) => inline(s, ctx, `${prefix}.${n}`, depth + 1);
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === "\\" && i + 1 < text.length && ESCAPABLE.includes(text.charAt(i + 1))) {
      buf += text.charAt(i + 1);
      i += 2;
      continue;
    }
    if (c === "`") {
      let run = 1;
      while (text.charAt(i + run) === "`") run++;
      const close = findCodeClose(text, i + run, run);
      if (close !== -1) {
        flush();
        let code = text.slice(i + run, close);
        if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ")) code = code.slice(1, -1);
        out.push(<code key={key()}>{code}</code>);
        i = close + run;
      } else {
        buf += "`".repeat(run);
        i += run;
      }
      continue;
    }
    if (c === "[") {
      const cm = ctx.cite ? sticky(CITE_AT, text, i) : null;
      if (cm && ctx.cite) {
        const refs = (cm[1] ?? "").split(",").map((r) => r.trim());
        flush();
        const node = ctx.cite(refs, key());
        if (node !== null && node !== undefined) {
          out.push(node);
          i += cm[0].length;
          continue;
        }
      }
      const lm = sticky(LINK_AT, text, i);
      if (lm) {
        flush();
        const k = key();
        out.push(
          <span key={k} className="dk-md-link" title={lm[2] ?? ""}>
            {nested(lm[1] ?? "")}
          </span>,
        );
        i += lm[0].length;
        continue;
      }
    }
    if (c === "!" && text.charAt(i + 1) === "[") {
      const im = sticky(IMAGE_AT, text, i);
      if (im) {
        flush();
        out.push(
          <span key={key()} className="dk-md-image" title={im[2] ?? ""}>
            {im[1] || "image"}
          </span>,
        );
        i += im[0].length;
        continue;
      }
    }
    if (c === "<") {
      const am = sticky(AUTOLINK_AT, text, i);
      if (am) {
        flush();
        out.push(
          <span key={key()} className="dk-md-link" title={am[1] ?? ""}>
            {am[1]}
          </span>,
        );
        i += am[0].length;
        continue;
      }
    }
    if (c === "*" || c === "_") {
      let run = 1;
      while (text.charAt(i + run) === c) run++;
      // Inside a word, underscores are part of a name such as snake_case.
      const wordBefore = i > 0 && /[A-Za-z0-9]/.test(text.charAt(i - 1));
      if (!(c === "_" && wordBefore)) {
        if (run >= 2) {
          const close = findClose(text, i + 2, c + c);
          if (close !== -1) {
            flush();
            const k = key();
            out.push(<strong key={k}>{nested(text.slice(i + 2, close))}</strong>);
            i = close + 2;
            continue;
          }
        }
        if (run === 1) {
          const close = findClose(text, i + 1, c);
          if (close !== -1) {
            flush();
            const k = key();
            out.push(<em key={k}>{nested(text.slice(i + 1, close))}</em>);
            i = close + 1;
            continue;
          }
        }
      }
      buf += c.repeat(run);
      i += run;
      continue;
    }
    if (c === "~" && text.charAt(i + 1) === "~") {
      const close = findClose(text, i + 2, "~~");
      if (close !== -1) {
        flush();
        const k = key();
        out.push(<del key={k}>{nested(text.slice(i + 2, close))}</del>);
        i = close + 2;
      } else {
        buf += "~~";
        i += 2;
      }
      continue;
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

const ALIGN_CLASS: Record<string, string> = {
  left: "dk-md-left",
  center: "dk-md-center",
  right: "dk-md-right",
};

function heading(level: number, key: string, children: ReactNode[]): ReactNode {
  // Message headings sit below the page's own: # becomes h3.
  if (level <= 1) return <h3 key={key}>{children}</h3>;
  if (level === 2) return <h4 key={key}>{children}</h4>;
  return <h5 key={key}>{children}</h5>;
}

function renderBlocks(blocks: readonly Block[], ctx: InlineContext, prefix: string): ReactNode[] {
  return blocks.map((b, idx) => {
    const k = `${prefix}${idx}`;
    switch (b.type) {
      case "p":
        return <p key={k}>{inline(b.text, ctx, k)}</p>;
      case "h":
        return heading(b.level, k, inline(b.text, ctx, k));
      case "code":
        return (
          <pre key={k} className="dk-md-pre">
            <code>{b.text}</code>
          </pre>
        );
      case "quote":
        return <blockquote key={k}>{renderBlocks(b.blocks, ctx, `${k}.`)}</blockquote>;
      case "hr":
        return <hr key={k} />;
      case "list": {
        const items = b.items.map((it, j) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: list items are positional and never reorder
          <li key={j}>
            {inline(it.text, ctx, `${k}.${j}`)}
            {it.children.length > 0 ? renderBlocks(it.children, ctx, `${k}.${j}.`) : null}
          </li>
        ));
        return b.ordered ? (
          <ol key={k} {...(b.start !== 1 ? { start: b.start } : {})}>
            {items}
          </ol>
        ) : (
          <ul key={k}>{items}</ul>
        );
      }
      case "table":
        return (
          <div key={k} className="dk-md-table">
            <table>
              <thead>
                <tr>
                  {b.head.map((cell, j) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: table cells are positional
                    <th key={j} className={ALIGN_CLASS[b.align[j] ?? ""]}>
                      {inline(cell, ctx, `${k}.h${j}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((row, r) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: table rows are positional
                  <tr key={r}>
                    {row.map((cell, j) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: table cells are positional
                      <td key={j} className={ALIGN_CLASS[b.align[j] ?? ""]}>
                        {inline(cell, ctx, `${k}.${r}.${j}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      default:
        return <Fragment key={k} />;
    }
  });
}

export function Markdown(props: {
  text: string;
  className?: string;
  renderCitation?: CitationRenderer;
}): ReactNode {
  const { text } = props;
  const blocks = useMemo(
    () => (text.length > MAX_MARKDOWN_CHARS ? null : parseBlocks(text)),
    [text],
  );
  const cls = props.className ? `dk-md ${props.className}` : "dk-md";
  if (blocks === null) return <div className={`${cls} dk-md-plain`}>{text}</div>;
  return <div className={cls}>{renderBlocks(blocks, { cite: props.renderCitation }, "b")}</div>;
}
