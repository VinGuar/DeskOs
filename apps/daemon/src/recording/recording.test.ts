import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { FakeKeychain, makeTempDir } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import {
  aliasesOf,
  leftBehind,
  type Recording,
  RecordingFetch,
  recordConnector,
  recordingSchema,
  scrubExchanges,
} from "./record.ts";
import { replayRecording } from "./replay.ts";
import { Scrubber } from "./scrub.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function temp(): string {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

describe("Scrubber: deny by default", () => {
  it("replaces every string but ids, kinds, states, times, and page tokens", () => {
    const s = new Scrubber();
    const out = s.value({
      id: "evt123",
      status: "confirmed",
      summary: "Dinner with the Lees",
      description: "Bring wine",
      nickname: "Bob",
      updated: "2026-12-29T10:00:00Z",
      start: { dateTime: "2026-12-30T19:00:00-05:00", timeZone: "America/New_York" },
      nextPageToken: "CkQKP",
      count: 3,
      primary: true,
    });
    expect(out).toEqual({
      id: "evt123",
      status: "confirmed",
      summary: "summary 1",
      description: "description 2",
      nickname: "nickname 3",
      updated: "2026-12-29T10:00:00Z",
      start: { dateTime: "2026-12-30T19:00:00-05:00", timeZone: "America/New_York" },
      nextPageToken: "CkQKP",
      count: 3,
      primary: true,
    });
  });

  it("replaces addresses everywhere, the same one the same way", () => {
    const s = new Scrubber();
    const out = s.value({
      id: "ann@corp.io",
      organizer: { email: "ann@corp.io", displayName: "Ann" },
      attendees: [{ email: "Bob@Corp.io" }, { email: "x@example.com" }],
    });
    expect(out).toEqual({
      id: "person1@example.com",
      organizer: {
        email: "person1@example.com",
        displayName: expect.stringMatching(/^displayName \d+$/),
      },
      attendees: [{ email: "person2@example.com" }, { email: "x@example.com" }],
    });
    expect(s.text("/calendars/ann%40corp.io/events?q=ann@corp.io")).toBe(
      "/calendars/ann%40corp.io/events?q=person1@example.com",
    );
  });

  it("never keeps a secret, and keeps only the mail headers that name nobody", () => {
    const s = new Scrubber();
    const out = s.value({
      access_token: "ya29.abc",
      refreshToken: "1//x",
      headers: [
        { name: "From", value: "Ann <ann@corp.io>" },
        { name: "Subject", value: "Salary review" },
        { name: "Content-Type", value: "text/plain; charset=utf-8" },
      ],
      body: { data: Buffer.from("My bank details are 1234").toString("base64url") },
      html_url: "https://github.com/ann/secret-plans/issues/1",
    }) as Record<string, unknown>;
    expect(out.access_token).toBe("[secret]");
    expect(out.refreshToken).toBe("[secret]");
    expect(out.headers).toEqual([
      { name: "From", value: "person1@example.com" },
      { name: "Subject", value: expect.stringMatching(/^header \d+$/) },
      { name: "Content-Type", value: "text/plain; charset=utf-8" },
    ]);
    const data = (out.body as { data: string }).data;
    expect(Buffer.from(data, "base64url").toString()).toMatch(/^Scrubbed text \d+\.$/);
    expect(out.html_url).toMatch(/^https:\/\/example\.com\/scrubbed\/\d+$/);
  });

  it("gives the owner's names one stand-in everywhere, also in addresses", () => {
    const s = new Scrubber({ aliases: new Map([["ann/secret-plans", "acme/repo-1"]]) });
    expect(s.text("/repos/ann/secret-plans/issues?page=2")).toBe(
      "/repos/acme/repo-1/issues?page=2",
    );
    expect(s.value({ full_name: "ann/secret-plans" })).toEqual({ full_name: "acme/repo-1" });
    expect(s.replaced()).toContain("ann/secret-plans");
    // Other words with it are still somebody's.
    expect(s.value({ body: "ann/secret-plans is due" })).toEqual({ body: "body 1" });
  });
});

describe("RecordingFetch", () => {
  it("keeps no sign-in answer, and only some headers; text that is not JSON is not kept", async () => {
    const answers: Record<string, Response> = {
      "https://oauth2.googleapis.com/token": Response.json({ access_token: "ya29" }),
      "https://graph.example.test/v1/oauth2/token": Response.json({ access_token: "x" }),
      "https://api.example.test/a?mail=ann@corp.io": Response.json(
        { id: "1", name: "Ann" },
        {
          headers: {
            etag: "W/1",
            "x-secret-header": "s",
            link: "<https://api.example.test/a?page=2>",
          },
        },
      ),
      "https://api.example.test/b": new Response("plain words about Ann", {
        headers: { "content-type": "text/plain" },
      }),
      "https://api.example.test/c": new Response("{not json", {
        headers: { "content-type": "application/json" },
      }),
      "https://api.example.test/d": new Response(null, { status: 204 }),
    };
    const rec = new RecordingFetch(async (url) => answers[url] as Response);
    for (const url of Object.keys(answers)) {
      const res = await rec.fetch(url, {});
      // The connector still gets the answer.
      expect(res.status).toBeLessThan(300);
    }
    const kept = scrubExchanges(rec, new Scrubber());
    expect(kept.map((k) => k.url)).toEqual(["/a?mail=person1@example.com", "/b", "/c", "/d"]);
    expect(kept[0]).toMatchObject({
      method: "GET",
      status: 200,
      headers: { etag: "W/1", link: "<https://api.example.test/a?page=2>" },
      body: { id: "1", name: "name 1" },
    });
    expect(kept[0]?.headers).not.toHaveProperty("x-secret-header");
    expect(kept.map((k) => k.body).slice(1)).toEqual([
      "Scrubbed text.",
      "(not JSON, not kept)",
      "",
    ]);
  });

  it("names stand-ins by their form, and skips short and config values", () => {
    expect(
      aliasesOf({
        id: "gh",
        kind: "vcs",
        provider: "github",
        repositories: ["ann/plans", "ann/plans"],
        channels: ["#launch", "#x"],
        folder: "notes",
      }),
    ).toEqual(
      new Map([
        ["ann/plans", "acme/repo-1"],
        ["launch", "name-2"],
        ["notes", "name-3"],
      ]),
    );
  });

  it("refuses a recording that still holds something it replaced", () => {
    const scrubber = new Scrubber();
    scrubber.value({ summary: "Dinner with the Lees" });
    const recording = {
      format: 1 as const,
      recorded_at: "2026-12-29T00:00:00.000Z",
      connector: { id: "c", kind: "calendar", provider: "google" },
      exchanges: [
        { method: "GET", url: "/x", status: 200, headers: {}, body: "Dinner with the Lees" },
      ],
      items: {},
    };
    expect(() => leftBehind(recording, scrubber)).toThrow(/nothing was written/);
    expect(() => leftBehind({ ...recording, exchanges: [] }, scrubber)).not.toThrow();
  });
});

/** A small GitHub with one issue and one commit, both full of things about people. */
function scriptedGitHub() {
  const now = new Date().toISOString();
  return async (href: string): Promise<Response> => {
    const { pathname } = new URL(href);
    if (pathname === "/user") return Response.json({ login: "ann-lee", id: 7 });
    if (pathname.endsWith("/issues")) {
      return Response.json([
        {
          id: 11,
          number: 3,
          title: "Ann's salary spreadsheet is wrong",
          body: "Mail ann.lee@corp.io before payroll",
          state: "open",
          html_url: "https://github.com/ann-lee/payroll/issues/3",
          user: { login: "ann-lee", id: 7 },
          labels: [{ name: "confidential" }],
          created_at: now,
          updated_at: now,
          closed_at: null,
        },
      ]);
    }
    if (pathname.endsWith("/commits")) {
      return Response.json([
        {
          sha: "a".repeat(40),
          html_url: "https://github.com/ann-lee/payroll/commit/aaa",
          commit: {
            message: "Raise for Bob",
            author: { name: "Ann Lee", email: "ann.lee@corp.io", date: now },
            committer: { name: "Ann Lee", email: "ann.lee@corp.io", date: now },
          },
          author: { login: "ann-lee", id: 7 },
        },
      ]);
    }
    if (pathname.endsWith("/actions/runs")) return Response.json({ workflow_runs: [] });
    return Response.json([]);
  };
}

/** A small Slack: one channel the owner chose, one message in it. */
function scriptedSlack() {
  const at = `${Math.floor(Date.now() / 1000) - 3600}.000100`;
  return async (href: string): Promise<Response> => {
    const method = new URL(href).pathname.split("/").pop();
    const ok = (body: object) =>
      Response.json(
        { ok: true, ...body },
        {
          headers: {
            "x-oauth-scopes": [
              ...["channels", "groups", "im", "mpim"].flatMap((s) => [`${s}:read`, `${s}:history`]),
              "users:read",
            ].join(","),
          },
        },
      );
    if (method === "auth.test")
      return ok({ user_id: "U0ME", team_id: "T01", url: "https://lees.slack.com/" });
    if (method === "users.conversations") {
      return ok({
        channels: [{ id: "C01", name: "payroll-secrets" }],
        response_metadata: { next_cursor: "" },
      });
    }
    if (method === "conversations.history") {
      return ok({
        messages: [
          { type: "message", ts: at, user: "U0ANN", text: "Bob's raise is seventeen percent" },
        ],
        has_more: false,
      });
    }
    if (method === "users.info") {
      return ok({
        user: {
          id: "U0ANN",
          name: "ann",
          profile: { display_name: "Ann Lee", real_name: "Ann Lee" },
        },
      });
    }
    return ok({ messages: [], has_more: false, response_metadata: { next_cursor: "" } });
  };
}

const PRIVATE = [
  "salary",
  "ann.lee@corp.io",
  "ann-lee",
  "payroll",
  "Raise for Bob",
  "Ann Lee",
  "seventeen percent",
  "confidential",
];

describe("recording a connector, then replaying it", () => {
  const cases = [
    {
      name: "GitHub",
      entry: { id: "gh", kind: "vcs", provider: "github", repositories: ["ann-lee/payroll"] },
      fetch: scriptedGitHub,
    },
    {
      name: "Slack",
      entry: { id: "talk", kind: "chat", provider: "slack", channels: ["#payroll-secrets"] },
      fetch: scriptedSlack,
    },
  ];

  for (const c of cases) {
    it(`${c.name}: keeps nothing about anybody, and reads the same back`, async () => {
      const keychain = new FakeKeychain();
      const workspacePath = temp();
      const { SecretStore } = await import("@deskos/core");
      const secrets = new SecretStore({
        internalDir: path.join(workspacePath, ".deskos"),
        workspaceId: "w",
        keychain,
      });
      await secrets.set(`connector/${c.entry.id}/token`, ["real", "token", "value"].join("-"));
      const fetch = c.fetch();
      const recording = await recordConnector({
        workspacePath,
        workspaceId: "w",
        entry: c.entry,
        keychain,
        scratchDir: temp(),
        fetch: (url) => fetch(url),
      });

      expect(recordingSchema.parse(recording)).toEqual(recording);
      const text = JSON.stringify(recording);
      for (const word of PRIVATE)
        expect(text.toLowerCase(), word).not.toContain(word.toLowerCase());
      expect(text).not.toContain("real-token-value");
      expect(Object.values(recording.items).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);

      const back = await replayRecording(recording, temp());
      expect(back.unanswered).toEqual([]);
      expect(back.counts).toEqual(recording.items);
    });
  }

  it("refuses a source that reads nothing over the network", async () => {
    await expect(
      recordConnector({
        workspacePath: temp(),
        workspaceId: "w",
        entry: { id: "docs", kind: "docs", provider: "folder", path: temp() },
        keychain: new FakeKeychain(),
        scratchDir: temp(),
      }),
    ).rejects.toThrow(/nothing to record/);
  });
});

/** Recordings of the owner's accounts, once there are any: each reads back as it read then. */
describe("recorded fixtures", () => {
  const dir = path.join(import.meta.dirname, "..", "..", "fixtures", "recorded");
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    files = [];
  }
  it.skipIf(files.length > 0)("none yet: the owner records them (RUNBOOK)", () => {
    expect(files).toEqual([]);
  });
  for (const file of files) {
    it(file, async () => {
      const recording: Recording = recordingSchema.parse(
        JSON.parse(readFileSync(path.join(dir, file), "utf8")),
      );
      const back = await replayRecording(recording, temp());
      expect(back.unanswered).toEqual([]);
      expect(back.counts).toEqual(recording.items);
    });
  }
});
