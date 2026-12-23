import { describe, expect, it } from "vitest";
import { redactSecrets, SECRET_MARK, SECRET_RULES } from "./secrets.ts";

// Fake secrets are assembled at runtime from short, repetitive pieces so
// scanners never see a literal (CLAUDE.md).
const r = (piece: string, n: number) => piece.repeat(n);
const FAKE = {
  pem: `${"-----BEGIN "}RSA PRIVATE KEY-----\n${r("QUJD", 16)}\n${r("ZGVm", 16)}\n-----END RSA PRIVATE KEY-----`,
  openssh: `${"-----BEGIN "}OPENSSH PRIVATE KEY-----\n${r("b3Bl", 20)}\n-----END OPENSSH PRIVATE KEY-----`,
  awsId: `AK${"IA"}${r("ABCD", 4)}`,
  codeHost: `gh${"p_"}${r("a1B2", 9)}`,
  codeHostFine: `github${"_pat_"}${r("11AB", 6)}_${r("cd34", 8)}`,
  gitlab: `gl${"pat-"}${r("x9Y8", 5)}`,
  chat: `xo${"xb-"}${r("1234", 3)}-${r("abcd", 4)}`,
  webhook: `https://hooks.${"slack"}.com/services/${r("T0", 5)}/${r("B1", 5)}/${r("zz", 10)}`,
  payment: `sk${"_live_"}${r("Pq7R", 6)}`,
  google: `AI${"za"}${r("Sy", 1)}${r("Ab3_", 8)}x`,
  model: `sk${"-ant-"}api03-${r("Zx9_", 8)}`,
  npm: `np${"m_"}${r("aB3d", 9)}`,
  jwt: `ey${"J"}${r("hbGci", 3)}.ey${"J"}${r("zdWIi", 3)}.${r("SflKx", 4)}`,
  modelPlain: `sk${"-"}${r("Zx9_", 6)}`,
  awsTemp: `AS${"IA"}${r("WXYZ", 4)}`,
};

/** Shorter than the real thing: must stay as written. */
const NEAR_MISSES = [
  `gh${"p_"}${r("a1", 5)}`,
  `github${"_pat_"}${r("ab", 5)}`,
  `gl${"pat-"}${r("x9", 4)}`,
  `xo${"xb-"}${r("12", 2)}`,
  `sk${"_live_"}${r("Pq", 4)}`,
  `AI${"za"}${r("Sy", 10)}`,
  `sk${"-"}${r("ab", 5)}`,
  `np${"m_"}${r("aB", 10)}`,
  `ey${"J"}${r("hbGci", 3)}.ey${"J"}${r("zdWIi", 3)}.${r("ab", 3)}`,
  `AK${"IA"}${r("AB", 5)}`,
  "bearer abc",
];

describe("redactSecrets (SPEC 9.6)", () => {
  it.each(Object.entries(FAKE))("removes a %s whole", (_name, secret) => {
    expect(redactSecrets(`before ${secret} after`)).toEqual({
      text: "before [redacted] after",
      count: 1,
    });
  });

  it.each(NEAR_MISSES)("leaves the near miss %s alone", (text) => {
    expect(redactSecrets(`see ${text} here`)).toEqual({ text: `see ${text} here`, count: 0 });
  });

  it("marks secrets with the audit log's marker", () => {
    expect(SECRET_MARK).toBe("[redacted]");
  });

  it("keeps the user name of a URL with a password, and the host", () => {
    const pass = r("pw7", 3);
    const out = redactSecrets(`db: postgres://admin:${pass}@db.internal:5432/app`);
    expect(out.text).toBe(`db: postgres://admin:${SECRET_MARK}@db.internal:5432/app`);
  });

  it("redacts headers and key-value pairs in many shapes", () => {
    const v = r("Qw9", 4);
    const cases: [string, string][] = [
      [`Authorization: Bearer ${v}`, `Authorization: Bearer ${SECRET_MARK}`],
      [`curl -H "Authorization: token ${v}"`, `curl -H "Authorization: token ${SECRET_MARK}"`],
      [`use bearer ${v}${v}`, `use bearer ${SECRET_MARK}`],
      [`use Bearer   ${v}${v}==`, `use Bearer   ${SECRET_MARK}`],
      [`Authorization:Bearer ${v}`, `Authorization:Bearer ${SECRET_MARK}`],
      [`Authorization :  Basic   ${v}`, `Authorization :  Basic   ${SECRET_MARK}`],
      [`Proxy-Authorization= token ${v}`, `Proxy-Authorization= token ${SECRET_MARK}`],
      [`password=${v}`, `password=${SECRET_MARK}`],
      [`DB_PASSWORD: ${v}`, `DB_PASSWORD: ${SECRET_MARK}`],
      [`{"api_key": "${v}"}`, `{"api_key": "${SECRET_MARK}"}`],
      [`client_secret='${v}'`, `client_secret='${SECRET_MARK}'`],
      [`Server=x;User Id=sa;Password=${v};`, `Server=x;User Id=sa;Password=${SECRET_MARK};`],
      [`export ACCESS_KEY=${v}`, `export ACCESS_KEY=${SECRET_MARK}`],
    ];
    for (const [input, expected] of cases) expect(redactSecrets(input).text).toBe(expected);
  });

  it("cuts an unterminated private key to the end", () => {
    const out = redactSecrets(`key:\n${"-----BEGIN "}PRIVATE KEY-----\n${r("QUJD", 10)}`);
    expect(out.text).toBe(`key:\n${SECRET_MARK}`);
  });

  it("is idempotent and counts every secret", () => {
    const text = `${FAKE.awsId} and ${FAKE.codeHost} and token=${r("Zz1", 3)}`;
    const once = redactSecrets(text);
    expect(once.count).toBe(3);
    const twice = redactSecrets(once.text);
    expect(twice).toEqual({ text: once.text, count: 0 });
    // Rules that keep a prefix see their own output again and must not count it.
    const kept = redactSecrets(
      `https://u:${r("Zz1", 3)}@h and Authorization: Bearer ${r("Qw9", 4)}`,
    );
    expect(kept.count).toBe(2);
    expect(redactSecrets(kept.text)).toEqual({ text: kept.text, count: 0 });
  });

  it("leaves ordinary text, hashes, ids, and short values alone", () => {
    const text = [
      "Plan the afternoon: review the budget, call Sam at 3pm.",
      `sha256 ${r("ab12", 16)}`,
      "id 0f8fad5b-d9cb-469f-a165-70867728950e",
      "tokens: 1200",
      "password: none",
      "Use the secret door on the left.",
      "the auth flow is ready",
      "https://example.com/path?q=1",
    ].join("\n");
    expect(redactSecrets(text)).toEqual({ text, count: 0 });
  });

  it("takes time in step with the text, also for one long word", () => {
    // A base64 blob in a mail or a long agent summary must not stall the daemon.
    for (const piece of ["b", "a-", "a.", "x:", "a@", "x/"]) {
      const word = piece.repeat(100_000);
      const started = performance.now();
      redactSecrets(word);
      expect(performance.now() - started, piece).toBeLessThan(1_000);
    }
    const word = "b".repeat(100_000);
    expect(redactSecrets(`${word} password=${word}`).text).toBe(`${word} password=[redacted]`);
  });

  it("names its rules", () => {
    expect(SECRET_RULES).toEqual([
      "private-key",
      "url-credentials",
      "auth-header",
      "bearer",
      "aws-key-id",
      "code-host-token",
      "gitlab-token",
      "chat-token",
      "chat-webhook",
      "payment-key",
      "google-api-key",
      "model-api-key",
      "npm-token",
      "jwt",
      "key-value",
    ]);
  });
});
