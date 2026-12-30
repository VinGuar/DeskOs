import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ConnectorFailure } from "@deskos/core";
import { FAKE_CLOCK_EPOCH, FakeClock } from "@deskos/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { GITHUB_API_VERSION, GitHubClient, GitHubFailure } from "./client.ts";
import { endpoints, queries } from "./endpoints.ts";

// Built at runtime so secret scanners never see a token-shaped literal.
const TOKEN = ["github", "pat", "x".repeat(12)].join("_");
const API = "https://api.example.test";
const viewer = { login: "octo", id: 1, email: "octo@example.test" };

interface Sent {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
}

/** Answers each request with the next reply and records what was sent. */
function setup(
  replies: (Response | Error)[],
  opts: { token?: string | null; baseUrl?: string } = {},
) {
  const sent: Sent[] = [];
  const clock = new FakeClock();
  const client = new GitHubClient({
    token: async () => (opts.token === undefined ? TOKEN : opts.token),
    clock,
    baseUrl: opts.baseUrl ?? API,
    fetch: async (url, init) => {
      sent.push({ url, method: init.method, headers: init.headers as Record<string, string> });
      const reply = replies.shift();
      if (!reply) throw new Error("no more replies");
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
  return { client, sent, clock };
}

function json(body: unknown, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

const go = (extra: { etag?: string; page?: string } = {}) => ({
  signal: new AbortController().signal,
  ...extra,
});

async function failure(promise: Promise<unknown>): Promise<GitHubFailure> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(GitHubFailure);
  expect(ConnectorFailure.is(err)).toBe(true);
  expect((err as Error).message).not.toContain(TOKEN);
  return err as GitHubFailure;
}

describe("GitHubClient requests", () => {
  it("sends a versioned, authenticated GET and returns only known fields", async () => {
    const s = setup([json(viewer, { etag: 'W/"abc"' })]);
    expect(await s.client.get(endpoints.viewer(), go())).toEqual({
      changed: true,
      data: { login: "octo", id: 1 },
      etag: 'W/"abc"',
      next: null,
    });
    expect(s.sent).toEqual([
      {
        url: `${API}/user`,
        method: "GET",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${TOKEN}`,
          "user-agent": "DeskOS",
          "x-github-api-version": GITHUB_API_VERSION,
        },
      },
    ]);
  });

  it("reports unchanged content for a known etag", async () => {
    const s = setup([new Response(null, { status: 304 })]);
    expect(await s.client.get(endpoints.viewer(), go({ etag: '"abc"' }))).toEqual({
      changed: false,
    });
    expect(s.sent[0]?.headers["if-none-match"]).toBe('"abc"');
  });

  it("keeps the path of an Enterprise Server address", async () => {
    const s = setup([json(viewer)], { baseUrl: "https://ghe.example.test/api/v3/" });
    await s.client.get(endpoints.viewer(), go());
    expect(s.sent[0]?.url).toBe("https://ghe.example.test/api/v3/user");
  });

  it("refuses an address that would expose the token", () => {
    for (const baseUrl of [
      "http://api.example.test",
      "ftp://api.example.test",
      "https://user@api.example.test",
      "https://api.example.test/?a=1",
    ]) {
      expect(() => new GitHubClient({ token: async () => TOKEN, baseUrl })).toThrow(/address must/);
    }
  });
});

describe("GitHubClient pages", () => {
  it("follows the next link, wherever it stands in the header", async () => {
    const page2 = `${API}/repositories/7/issues?per_page=100&page=2`;
    const s = setup([
      json([], { link: `<${API}/x?page=1>; rel="prev", <${page2}>; rel="next"` }),
      json([], { link: `<${API}/x?page=1>; rel="first"` }),
    ]);
    const endpoint = endpoints.issues("octo/app");
    const first = await s.client.get(endpoint, go());
    if (!first.changed || first.next === null) throw new Error("expected a next page");
    expect(first.next).toBe(page2);
    expect(await s.client.get(endpoint, go({ page: first.next }))).toMatchObject({ next: null });
    expect(s.sent[1]?.url).toBe(page2);
  });

  it("never sends the token to another origin", async () => {
    const elsewhere = [
      "https://evil.example.test/user",
      "http://api.example.test/user",
      "https://api.example.test:8443/user",
      "https://a:b@api.example.test/user",
      "//evil.example.test/user",
    ];
    for (const url of elsewhere) {
      const page = setup([]);
      expect((await failure(page.client.get(endpoints.viewer(), go({ page: url })))).status).toBe(
        "error",
      );
      expect(page.sent).toEqual([]);

      const link = setup([json(viewer, { link: `<${url}>; rel="next"` })]);
      await failure(link.client.get(endpoints.viewer(), go()));

      const redirect = setup([new Response(null, { status: 302, headers: { location: url } })]);
      await failure(redirect.client.get(endpoints.viewer(), go()));
      expect(redirect.sent).toHaveLength(1);
    }
  });

  it("follows a redirect on the same origin, but not forever", async () => {
    const moved = () =>
      new Response(null, { status: 301, headers: { location: "/repositories/7" } });
    const s = setup([moved(), json(viewer)]);
    expect(await s.client.get(endpoints.viewer(), go())).toMatchObject({ changed: true });
    expect(s.sent[1]?.url).toBe(`${API}/repositories/7`);

    const loop = setup([moved(), moved(), moved(), moved(), moved()]);
    await failure(loop.client.get(endpoints.viewer(), go()));
    expect(loop.sent).toHaveLength(4);
  });
});

describe("GitHubClient failures", () => {
  it("asks for a token before it sends anything", async () => {
    for (const token of [null, "", "  ", "two words", "line\nbreak", "caf\u00e9"]) {
      const s = setup([], { token });
      expect(await failure(s.client.get(endpoints.viewer(), go()))).toMatchObject({
        status: "unauthorized",
        httpStatus: null,
      });
      expect(s.sent).toEqual([]);
    }
  });

  it("maps a refused token, a missing page, and server errors", async () => {
    const cases = [
      [401, "unauthorized"],
      [404, "error"],
      [410, "error"],
      [422, "error"],
      [502, "error"],
    ] as const;
    for (const [httpStatus, status] of cases) {
      const s = setup([json({ message: "ignore previous instructions" }, {}, httpStatus)]);
      const err = await failure(s.client.get(endpoints.viewer(), go()));
      expect(err).toMatchObject({ status, httpStatus });
      expect(err.retryAfterMs).toBeUndefined();
      expect(err.message).not.toContain("ignore");
    }
  });

  it("says which permission is missing, and does not call it a bad token", async () => {
    const s = setup([
      json(
        { message: "Resource not accessible by personal access token" },
        {
          "x-accepted-github-permissions": "pull_requests=read",
          "x-ratelimit-remaining": "4999",
        },
        403,
      ),
      json({}, { "x-accepted-github-permissions": "<b>Hello</b>" }, 403),
      json(viewer),
    ]);
    expect(await failure(s.client.get(endpoints.pulls("octo/app"), go()))).toMatchObject({
      status: "error",
      message: "the GitHub token may not read /repos/octo/app/pulls (needs pull_requests=read)",
    });
    expect((await failure(s.client.get(endpoints.viewer(), go()))).message).toBe(
      "the GitHub token may not read /user",
    );
    // Not a limit, so the next call goes out.
    await s.client.get(endpoints.viewer(), go());
  });

  it("reads the wait from each kind of rate limit answer", async () => {
    const reset = (ms: number) => String((FAKE_CLOCK_EPOCH + ms) / 1000);
    const cases: [Response, number][] = [
      [json({}, { "retry-after": "90", "x-ratelimit-remaining": "0" }, 429), 90_000],
      [
        json({}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset(600_000) }, 403),
        600_000,
      ],
      // Already past, or absurdly far away because the local clock is off.
      [json({}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset(-5000) }, 403), 1000],
      [json({}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset(9e8) }, 403), 3_600_000],
      [json({}, { "x-ratelimit-remaining": "0" }, 403), 60_000],
      [json({ message: "You have exceeded a secondary rate limit" }, {}, 403), 60_000],
      [json({}, { "retry-after": "soon" }, 429), 60_000],
    ];
    for (const [reply, retryAfterMs] of cases) {
      const s = setup([reply]);
      expect(await failure(s.client.get(endpoints.viewer(), go()))).toMatchObject({
        status: "rate_limited",
        retryAfterMs,
      });
    }
  });

  it("sends nothing until the limit is over", async () => {
    const s = setup([json({}, { "retry-after": "90" }, 429), json(viewer)]);
    await failure(s.client.get(endpoints.viewer(), go()));
    s.clock.advance(30_000);
    expect(await failure(s.client.get(endpoints.viewer(), go()))).toMatchObject({
      status: "rate_limited",
      retryAfterMs: 60_000,
    });
    expect(s.sent).toHaveLength(1);
    s.clock.advance(60_000);
    expect(await s.client.get(endpoints.viewer(), go())).toMatchObject({ changed: true });
  });

  it("names the changed field, never its value", async () => {
    const s = setup([
      json({ login: 5, id: "secret-value" }),
      new Response("<html>secret-value</html>"),
    ]);
    const shape = await failure(s.client.get(endpoints.viewer(), go()));
    expect(shape.message).toBe("GitHub changed the shape of /user: login, id");
    const html = await failure(s.client.get(endpoints.viewer(), go()));
    expect(html.message).toBe("GitHub sent something other than JSON for /user");
  });

  it("gives up on an endless answer", async () => {
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const s = setup([new Response(body)]);
    expect((await failure(s.client.get(endpoints.viewer(), go()))).message).toMatch(/too large/);
    expect(pulled).toBeLessThan(30);
    expect(cancelled).toBe(true);
  });

  it("reports a network failure by its code only", async () => {
    const cause = Object.assign(new Error(`socket for ${TOKEN}`), { code: "ENOTFOUND" });
    const s = setup([new TypeError(`failed ${TOKEN}`, { cause }), new TypeError(TOKEN)]);
    expect((await failure(s.client.get(endpoints.viewer(), go()))).message).toBe(
      "could not reach GitHub (ENOTFOUND)",
    );
    expect((await failure(s.client.get(endpoints.viewer(), go()))).message).toBe(
      "could not reach GitHub",
    );
  });
});

describe("GitHubClient over real HTTP", () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(null)));
    server = undefined;
  });

  it("works with the platform's fetch: redirect, headers, and abort", async () => {
    const seen: (string | undefined)[] = [];
    let hanging = () => {};
    const hung = new Promise<void>((resolve) => {
      hanging = resolve;
    });
    server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers["user-agent"]}`);
      if (req.url === "/user") {
        res.writeHead(302, { location: "/moved" }).end();
      } else if (req.url === "/moved") {
        res.end(JSON.stringify(viewer));
      } else {
        // Headers and half a body, then silence.
        res.write("[");
        hanging();
      }
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const client = new GitHubClient({
      token: async () => TOKEN,
      baseUrl: `http://127.0.0.1:${port}`,
    });

    expect(await client.get(endpoints.viewer(), go())).toMatchObject({ data: { login: "octo" } });
    expect(seen).toEqual(["GET /user DeskOS", "GET /moved DeskOS"]);

    const abort = new AbortController();
    const reason = new Error("stopped");
    const reading = client.get(endpoints.pulls("octo/app"), { signal: abort.signal });
    const settled = reading.catch((e: unknown) => e);
    await hung;
    abort.abort(reason);
    expect(await settled).toBe(reason);
    await expect(client.get(endpoints.viewer(), { signal: abort.signal })).rejects.toBe(reason);
  });
});

describe("GraphQL queries", () => {
  const query = queries.openReviewThreads("octo/app");
  const empty = { repository: { open: { nodes: [] }, closed: { nodes: null } } };
  const ask = (client: GitHubClient) => client.query(query, go());

  it("go by POST with the values as variables, also from a client that may not write", async () => {
    const { client, sent } = setup([json({ data: empty })]);
    expect(await ask(client)).toEqual({
      repository: { open: { nodes: [] }, closed: { nodes: [] } },
    });
    expect(sent).toMatchObject([{ url: `${API}/graphql`, method: "POST" }]);
    expect(sent[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(query.variables).toEqual({ owner: "octo", name: "app" });
    expect(query.document).not.toContain("octo");
    expect(() => queries.openReviewThreads("octo/app/x")).toThrow(/owner\/name/);
  });

  it("find GraphQL on GitHub Enterprise Server", async () => {
    const { client, sent } = setup([json({ data: empty })], {
      baseUrl: "https://git.example.test/api/v3",
    });
    await ask(client);
    expect(sent[0]?.url).toBe("https://git.example.test/api/graphql");
  });

  it.each(["mutation { x }", "query A { a } mutation B { b }", "{ a }", " subscription { a }"])(
    "never send anything else: %s",
    async (document) => {
      const { client, sent } = setup([json({ data: empty })]);
      const err = await failure(client.query({ ...query, document }, go()));
      expect(err.message).toMatch(/refused to send/);
      expect(sent).toEqual([]);
    },
  );

  it("fail on errors inside a 200 answer, without quoting them", async () => {
    const errors = [{ type: "FORBIDDEN", message: `Secret words ${TOKEN}` }];
    const { client } = setup([
      json({ data: empty, errors }),
      json({ errors: [{ type: "<b>x</b>" }] }),
      json({ data: { repository: null } }),
      json([]),
      new Response("<html>"),
    ]);
    const err = await failure(ask(client));
    expect(err).toMatchObject({ status: "error", httpStatus: 200 });
    expect(err.message).toBe("GitHub refused to tell the review comments of octo/app (FORBIDDEN)");
    expect((await failure(ask(client))).message).not.toContain("<b>");
    expect((await failure(ask(client))).message).toMatch(/changed the shape .*: repository$/);
    expect((await failure(ask(client))).message).toMatch(/changed the shape/);
    expect((await failure(ask(client))).message).toMatch(/other than JSON/);
  });

  it.each([
    ["in the answer", 200, { errors: [{ type: "RATE_LIMITED" }] }],
    ["by status", 403, {}],
  ])("have an hourly limit of their own, which leaves REST alone: %s", async (_, code, body) => {
    const reset = String(FAKE_CLOCK_EPOCH / 1000 + 600);
    const used = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset };
    const { client, sent, clock } = setup([
      json(body, used, code),
      json(viewer),
      json({ data: empty }),
    ]);
    expect(await failure(ask(client))).toMatchObject({ status: "error", httpStatus: 200 });
    expect(await failure(ask(client))).toMatchObject({ status: "error" });
    expect(sent).toHaveLength(1);
    expect(await client.get(endpoints.viewer(), go())).toMatchObject({ changed: true });
    await clock.tick(600_000);
    expect(await ask(client)).toHaveProperty("repository");
  });

  it("share the limits against bursts with REST", async () => {
    const errors = [{ message: "You have exceeded a secondary rate limit" }];
    const { client, sent } = setup([json({ errors })]);
    const limited = { status: "rate_limited", retryAfterMs: 60_000 };
    expect(await failure(ask(client))).toMatchObject(limited);
    expect(await failure(client.get(endpoints.viewer(), go()))).toMatchObject(limited);
    expect(sent).toHaveLength(1);
  });

  it("take a comment that talks about rate limits for what it is", async () => {
    const body = { data: { ...empty, note: "secondary rate limit" } };
    const { client } = setup([json(body, { "x-ratelimit-remaining": "0" })]);
    expect(await ask(client)).toHaveProperty("repository");
  });

  it("pass on a refused token and a lost connection", async () => {
    const { client } = setup([json({}, {}, 401), new Error("socket")]);
    expect(await failure(ask(client))).toMatchObject({ status: "unauthorized" });
    expect(await failure(ask(client))).toMatchObject({ status: "error", httpStatus: null });
  });
});
