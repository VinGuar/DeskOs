import { describe, expect, it } from "vitest";
import { lastLines, redactTerminal } from "./terminal.ts";

// Fake secrets are assembled at runtime from short, repetitive pieces so
// scanners never see a literal (CLAUDE.md).
const r = (piece: string, n: number) => piece.repeat(n);
const PW = r("Hu7", 3);
const SPACED = `${r("Hu7", 2)} two ${r("Wq9", 2)}`;
const M = "[redacted]";
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const command = (text: string) => redactTerminal({ command: text, output: null }).command;
const output = (text: string, cmd = "run it") =>
  redactTerminal({ command: cmd, output: text }).output;

describe("redactTerminal: the command", () => {
  it.each([
    // After a flag, in every shell's quotes.
    [`tool --password ${PW} --port 80`, `tool --password ${M} --port 80`],
    [`tool --password=${PW} x`, `tool --password=${M} x`],
    [`tool --api-key "${SPACED}" x`, `tool --api-key ${M} x`],
    [`tool --pass '${SPACED}' x`, `tool --pass ${M} x`],
    [`tool --token ab"${SPACED}"cd x`, `tool --token ${M} x`],
    [`tool --secret ${PW}\\ more x`, `tool --secret ${M} x`],
    [`tool --secret "a\\"${SPACED}" x`, `tool --secret ${M} x`],
    [`tool --secret "${SPACED}`, `tool --secret ${M}`],
    [`tool --secret "${SPACED}\\`, `tool --secret ${M}`],
    [`Connect-It -Password ${PW} -Name x`, `Connect-It -Password ${M} -Name x`],
    // Given a name, also a short one or one with spaces.
    [`DB_PASSWORD='${SPACED}' run`, `DB_PASSWORD=${M} run`],
    [`DB_PASS=abc run`, `DB_PASS=${M} run`],
    [`STRIPE_KEY=${PW} run`, `STRIPE_KEY=${M} run`],
    [`$env:API_TOKEN = "${SPACED}"; run`, `$env:API_TOKEN = ${M} run`],
    [`set -x API_TOKEN ${PW}`, `set -x API_TOKEN ${M}`],
    [`setx API_TOKEN ${PW}`, `setx API_TOKEN ${M}`],
    [`get -H "X-Token: Bearer ${PW}"`, `get -H "X-Token: ${M}`],
    [`ConvertTo-SecureString "${SPACED}" -AsPlainText`, `ConvertTo-SecureString ${M} -AsPlainText`],
    // Name and secret in one word.
    [`curl -u me:${PW} https://x.test`, `curl -u me:${M} https://x.test`],
    [`curl --user "me:${SPACED}" https://x.test`, `curl --user me:${M} https://x.test`],
    [`curl -u me https://x.test`, `curl -u me https://x.test`],
    [`get https://me:${PW}@x.test/a`, `get https://me:${M}@x.test/a`],
    // Piped or handed in.
    [`echo ${PW} | tool login --password-stdin`, `${M}| tool login --password-stdin`],
    [`echo ${PW} | sudo -S ls`, `${M}| sudo -S ls`],
    [`tool <<< "${SPACED}"`, `tool <<< ${M}`],
    [`tool <<END\n${PW}\nEND`, "tool <<END\n..."],
    // Short flags of programs known to take one.
    [`mysql -uroot -p${PW} shop`, `mysql -uroot -p${M} shop`],
    [`sshpass -p '${SPACED}' ssh me@x`, `sshpass -p ${M} ssh me@x`],
    [`openssl enc -pass pass:${PW} -in a`, `openssl enc -pass ${M} -in a`],
    // Plain words.
    [`docker login -u me -p ${PW} x.test`, `docker login ${M}`],
    [`net use x: ${PW} /user:me`, `net use ${M}`],
    [`gh secret set NAME --body ${PW}`, `gh secret set ${M}`],
    [`heroku config:set A=${PW}`, `heroku config:set ${M}`],
  ])("%s", (typed, kept) => {
    expect(command(typed)).toBe(kept);
  });

  it.each([
    "pnpm test login.test.ts",
    "ls -p src",
    "mkdir -p a/b",
    "node build.js --port 80 --name keyboard",
    `say "don't stop" | grep stop`,
    "cat notes.md | sort -S 10M",
    "cd C:\\work\\garden",
    "docker compose up -d",
  ])("leaves an ordinary one as it is: %s", (typed) => {
    expect(command(typed)).toBe(typed);
  });

  it("does not keep one of an absurd length", () => {
    expect(redactTerminal({ command: "a ".repeat(9000), output: "x" })).toEqual({
      command: "(long command left out)",
      output: null,
    });
  });
});

describe("redactTerminal: what it printed", () => {
  it("takes named values, also short ones and ones in quotes", () => {
    expect(output(`password: abc\nuser: me\n"api_key": "${SPACED}",\nready`)).toBe(
      `password: ${M}\nuser: me\n"api_key": ${M}\nready`,
    );
  });

  it("takes what the command gave, where a program says it again with no name", () => {
    const text = `cannot sign in with ${PW}, sorry`;
    expect(output(text, `tool --token ${PW}`)).toBe(`cannot sign in with ${M}, sorry`);
    expect(output(text, `mysql -p${PW}`)).toBe(`cannot sign in with ${M}, sorry`);
    expect(output(text, `curl -u me:${PW} x`)).toBe(`cannot sign in with ${M}, sorry`);
    expect(output(text, `echo ${PW} | sudo -S ls`)).toBe(`cannot sign in with ${M}, sorry`);
  });

  it("is not fooled by colors, titles, links, hidden characters, or a line drawn again", () => {
    const key = `AK${"IA"}${r("ABCD", 4)}`;
    const split = `${key.slice(0, 9)}${ESC}[1;31m${key.slice(9)}${ESC}[0m`;
    expect(output(`id ${split} ok`)).toBe(`id ${M} ok`);
    expect(output(`${ESC}]0;${PW}${BEL}ready`)).toBe("ready");
    expect(output(`${ESC}]8;;https://x.test${ESC}\\link${ESC}]8;;${ESC}\\`)).toBe("link");
    expect(output(`id ${key.slice(0, 9)}\u200b${key.slice(9)}`)).toBe(`id ${M}`);
    expect(output("10%\r50%\r100%\r\ndone\r\n")).toBe("100%\ndone\n");
  });

  it("takes a private key whose beginning was lost", () => {
    const tail = `${r("QUJD", 16)}\n${r("ZGVm", 16)}\n-----END RSA PRIVATE KEY-----\nready`;
    expect(output(tail)).toBe(`${M}\nready`);
    const whole = `ok\n${"-----BEGIN "}RSA PRIVATE KEY-----\n${tail}`;
    expect(output(whole)).toBe(`ok\n${M}\nready`);
  });

  it("keeps the end of a long one, whole lines only, and no line that is data", () => {
    const long = output(`${`${"a line of it ".repeat(8)}\n`.repeat(1000)}last`) as string;
    expect(long.length).toBeLessThanOrEqual(64_000);
    expect(long.startsWith("a line of it")).toBe(true);
    expect(long.endsWith("\nlast")).toBe(true);
    expect(output(`a\n${"x".repeat(5000)}\nb`)).toBe("a\n(long line left out)\nb");
    expect(output("x".repeat(70_000))).toBe("");
  });

  it.each([
    "cat .env",
    "type .env.local",
    "printenv",
    "env",
    "cd a && env | sort",
    "Get-ChildItem env:",
    "gh auth token",
    "cat ~/.ssh/id_ed25519",
    "cat server.pem",
    "op read x",
    "openssl rand -hex 32",
    "kubectl get secret web -o yaml",
  ])("keeps nothing of what %s printed", (typed) => {
    expect(output(PW, typed)).toBeNull();
  });

  it("leaves ordinary output alone", () => {
    const text = [
      "Tests  3 failed | 20 passed",
      "src/a.ts:12:5 - error TS2304: Cannot find name 'x'.",
      `sha256 ${r("ab12", 16)}`,
      "it's done, don't wait",
    ].join("\n");
    expect(output(text)).toBe(text);
  });

  it("takes time in step with the text", () => {
    const pieces = [
      "b",
      "a-",
      "token",
      "--token ",
      '"',
      "'",
      "\\",
      "-u ",
      "|",
      "sudo ",
      ESC,
      "=\n",
    ];
    for (const piece of pieces) {
      const text = piece.repeat(Math.floor(15_000 / piece.length));
      const started = performance.now();
      redactTerminal({ command: `x${text}`, output: text });
      redactTerminal({ command: "run", output: piece.repeat(40_000) });
      expect(performance.now() - started, piece).toBeLessThan(2_000);
    }
  });
});

describe("lastLines", () => {
  it("cuts at a line's start", () => {
    expect(lastLines("ab\ncd\nef", 5)).toBe("cd\nef");
    expect(lastLines("ab\ncd\nef", 4)).toBe("ef");
    expect(lastLines("abcdef", 3)).toBe("");
    expect(lastLines("ab", 3)).toBe("ab");
  });
});
