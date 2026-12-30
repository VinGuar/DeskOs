import { visibleText } from "../util/text.ts";
import { KEY_WORDS, redactSecrets, SECRET_MARK } from "./secrets.ts";

/**
 * Redaction for a command and what it printed (SPEC 9.6, F3 AC4). A command
 * line has secrets in places prose does not: after a flag, piped into a
 * program, in quotes with spaces. Nobody reads a recorded command to run it
 * again, so in doubt this takes too much, where `redactSecrets` takes too
 * little. Design: DECISIONS.md "Terminal history (M5-T01, part 3a)".
 */

/** A longer command says nothing in a list, and is not worth searching for secrets. */
const MAX_COMMAND_CHARS = 16_000;
const MAX_OUTPUT_CHARS = 64_000;
/** A longer line is data, not a message. Left out whole: a cut could leave half a secret. */
const MAX_LINE_CHARS = 4000;
const LONG_LINE = "(long line left out)";

/** One word of a shell: quoted parts keep their spaces, and an open quote runs to the end. */
const WORD = String.raw`(?:"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'[^']*(?:'|$)|\\(?:[\s\S]|$)|[^\s"'\\])+`;
/** The same on one line, for output: an apostrophe there is mostly just that. */
const LINE_WORD = String.raw`(?:"(?:[^"\\\n]|\\[^\n])*"|'[^'\n]*'|[^\s])+`;
const KEYS = `(?:${KEY_WORDS}|pass(?![a-z])|[_-]key(?![a-z])|_auth(?![a-z]))`;
const NAME = String.raw`(?<![\w.-])[\w.-]*${KEYS}[\w.-]*`;
const SCHEME = String.raw`(?:(?:bearer|basic|token)\s+)?`;

const named = (word: string) =>
  new RegExp(String.raw`(${NAME}["']?\]?\s*[:=]\s*)(${SCHEME}${word})`, "gi");
const NAMED = named(WORD);
const NAMED_IN_OUTPUT = named(LINE_WORD);

/** Each: what stays, then what goes. */
const IN_COMMANDS: readonly RegExp[] = [
  NAMED,
  // --token x, -Password x
  new RegExp(String.raw`((?<!\S)--?[\w-]*${KEYS}[\w-]*\s+)(${WORD})`, "gi"),
  // set -x API_TOKEN x, setx API_TOKEN x
  new RegExp(String.raw`(\bset(?:env|x)?(?:\s+-\w+)*\s+${NAME}\s+)(${WORD})`, "gi"),
  new RegExp(String.raw`(\bConvertTo-SecureString\s+(?:-String\s+)?)(${WORD})`, "gi"),
  // A text handed to a program's input.
  new RegExp(String.raw`(<<<\s*)(${WORD})`, "g"),
  // echo x | sudo -S, echo x | tool login --password-stdin
  /^()([\s\S]+?)(?=\|[^|]*(?:--[\w-]*stdin\b|\bsudo\s[^|]*-\w*S\b))/g,
  // Programs that take a secret as a plain word.
  /(\b(?:docker|podman|helm\s+registry|az|npm|oc|vault|doctl|heroku|cf|snowsql|op|bw|gcloud\s+auth)\s+login\b)([\s\S]+)/gi,
  /(\bnet1?(?:\.exe)?\s+use[r]?\b)([\s\S]+)/gi,
  /(\b(?:secrets?\s+(?:set|create|put|add|update|versions)|config:set|(?:set|put|create|update)-?secret(?:-value)?|put-parameter|cmdkey|htpasswd|chpasswd)\b)([\s\S]+)/gi,
];

/** -u name:secret, for the programs that write it so. */
const USER = new RegExp(String.raw`((?<!\S)(?:-u|--user|--proxy-user)(?:\s+|=)?)(${WORD})`, "g");
const SHORT_FLAG = new RegExp(
  String.raw`((?<!\S)-(?:pass(?:in|out)?|[pPawUHkK])(?:\s+|=)?)(${WORD})`,
  "g",
);
/** Programs where one of those short flags may hold a secret. */
const TAKES_SHORT_FLAG =
  /\b(?:mysql\w*|mariadb[\w-]*|sshpass|7z\w*|zip|unzip|rar|unrar|redis-cli|mongo\w*|sqlcmd|bcp|ldap\w+|smbclient|openssl|ipmitool|plink|pscp|putty|xfreerdp|rclone|snmp\w+)\b/i;

/** What these print is secrets, often with no name next to them. */
const PRINTS_SECRETS =
  /\.env\b|\b(?:printenv|credentials?|secrets?|keychain|find-generic-password|find-internet-password|id_(?:rsa|dsa|ecdsa|ed25519)|netrc|pgpass|npmrc|kubeconfig|mkpasswd|pwgen|print-access-token|get-login-password|get-session-token|assume-role)\b|\benv:|\b(?:auth|account)\s+(?:token|get-access-token|print)|\b(?:pass|op|bw|vault|sops|gpg|age|lpass|chamber|doppler)\s|\bopenssl\s+(?:rand|gen\w+|rsa|pkey|ec|enc)\b|\.(?:pem|key|p12|pfx|kdbx)\b|(?:^|[;&|(]\s*)(?:sudo\s+)?(?:env|set|export|declare|Get-Variable)\b/i;

/** The end of a key whose beginning is not there: everything before it may be the key. */
const KEY_END = /^[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/;

export interface TerminalText {
  command: string;
  /** Null: there was none, or it is of a kind that is never kept. */
  output: string | null;
}

/** Idempotent only in that nothing it took comes back; do not count on equal text. */
export function redactTerminal(given: TerminalText): TerminalText {
  const raw = plain(given.command).trim();
  if (raw.length > MAX_COMMAND_CHARS) return { command: "(long command left out)", output: null };
  const printsSecrets = PRINTS_SECRETS.test(raw);
  /** What was taken from the command: a program may print it back with no name to it. */
  const taken = new Set<string>();
  const command = redactCommand(raw, taken);
  if (given.output === null || printsSecrets) return { command, output: null };
  return { command, output: redactOutput(given.output, taken) };
}

function redactCommand(raw: string, taken: Set<string>): string {
  // The text of a file typed after `<<END` is not the command.
  const inline = /(?<!<)<<(?!<)-?\s*["']?\w+[^\n]*\n/.exec(raw);
  let out = inline ? `${raw.slice(0, inline.index + inline[0].length)}...` : raw;
  const take = (keep: string, value: string) => {
    remember(value, taken);
    // The space between a word that stays and what follows it.
    return `${keep}${/\s$/.test(keep) || !/^\s/.test(value) ? "" : " "}${SECRET_MARK}`;
  };
  for (const rule of IN_COMMANDS)
    out = out.replace(rule, (_m, keep: string, value: string) => take(keep, value));
  out = out.replace(USER, (whole, flag: string, word: string) => {
    const at = word.indexOf(":");
    if (at === -1) return whole;
    remember(word.slice(at + 1), taken);
    return `${flag}${word.slice(0, at).replace(/["']/g, "")}:${SECRET_MARK}`;
  });
  if (TAKES_SHORT_FLAG.test(out))
    out = out.replace(SHORT_FLAG, (_m, flag: string, word: string) => take(flag, word));
  return redactSecrets(out).text;
}

/** Values long enough not to be an ordinary short word. */
function remember(value: string, taken: Set<string>): void {
  for (const part of [value.trim(), ...value.split(/\s+/)]) {
    const bare = part.replace(/^["']|["']$/g, "");
    if (bare.length >= 4 && !bare.includes(SECRET_MARK)) taken.add(bare);
  }
}

function redactOutput(given: string, taken: ReadonlySet<string>): string {
  let text = lastLines(plain(given), MAX_OUTPUT_CHARS);
  text = text
    .split("\n")
    .map((l) => (l.length > MAX_LINE_CHARS ? LONG_LINE : l))
    .join("\n");
  const end = KEY_END.exec(text);
  if (end && !KEY_BEGIN.test(end[0])) text = SECRET_MARK + text.slice(end[0].length);
  // The longest first: a shorter one may be a part of it.
  for (const value of [...taken].sort((a, b) => b.length - a.length))
    text = text.replaceAll(value, SECRET_MARK);
  text = text.replace(NAMED_IN_OUTPUT, (_m, keep: string) => `${keep}${SECRET_MARK}`);
  return redactSecrets(text).text;
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
/** Colors, cursor moves, titles, links. Left in, one could split a secret in two. */
const SEQUENCES = new RegExp(
  [
    `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\|$)`,
    `${ESC}[PX^_][^${ESC}]*(?:${ESC}\\\\|$)`,
    `${ESC}\\[[0-?]*[ -/]*[@-~]`,
    `${ESC}[ -/]*[0-~]`,
  ].join("|"),
  "g",
);

/** What a reader saw, near enough: no sequences, and of a line drawn over itself the last state. */
function plain(text: string): string {
  const lines = text.replace(SEQUENCES, "").replace(/\r+\n/g, "\n").split("\n");
  return visibleText(
    lines
      .map((l) => {
        const drawn = l.replace(/\r+$/, "");
        return drawn.slice(drawn.lastIndexOf("\r") + 1);
      })
      .join("\n"),
  );
}

/** The end of a text, whole lines only. */
export function lastLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const at = text.indexOf("\n", text.length - max - 1);
  return at === -1 ? "" : text.slice(at + 1);
}
