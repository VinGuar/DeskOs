import { FakeClock } from "@deskos/testkit";
import { describe, expect, it } from "vitest";
import { isPublicAddress } from "./addresses.ts";
import { CalendarFeed, feedUrl } from "./feed.ts";

const PUBLIC = "93.184.216.34";
/** Stands for the secret part of an address. */
const SECRET = ["private", "part"].join("-");
const ADDRESS = `https://cal.example.com/${SECRET}/basic.ics`;

function feed(
  answers: (Response | Error)[],
  opts: { address?: string | null; hosts?: Record<string, string[]> } = {},
) {
  const calls: string[] = [];
  const clock = new FakeClock();
  const source = new CalendarFeed({
    address: async () => (opts.address === undefined ? ADDRESS : opts.address),
    fetch: async (url, init) => {
      expect(init).toMatchObject({ method: "GET", redirect: "manual" });
      calls.push(url);
      const answer = answers.shift();
      if (!answer) throw new Error("no answer left");
      if (answer instanceof Error) throw answer;
      return answer;
    },
    resolve: async (host) => (opts.hosts ? (opts.hosts[host] ?? []) : [PUBLIC]),
    clock,
  });
  const read = (signal = new AbortController().signal) => source.read(signal);
  return { read, calls, clock };
}
const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("should have failed");
    },
    (err: Error & { status?: string; retryAfterMs?: number }) => {
      expect(err.message).not.toContain(SECRET);
      expect(err.message).not.toContain("example.com");
      return err;
    },
  );

describe("CalendarFeed", () => {
  it("reads the feed, also from a webcal address", async () => {
    const { read, calls } = feed([new Response("hello")], {
      address: ` ${ADDRESS.replace("https", "webcal")}\n`,
    });
    expect(Buffer.from(await read()).toString()).toBe("hello");
    expect(calls).toEqual([ADDRESS]);
  });

  it("follows redirects, relative ones too", async () => {
    const { read, calls } = feed([
      redirect("/b"),
      redirect("https://other.example.com/c", 308),
      new Response("x"),
    ]);
    await read();
    expect(calls.slice(1)).toEqual(["https://cal.example.com/b", "https://other.example.com/c"]);
  });

  it.each([
    ["to http", "http://cal.example.com/", /does not open/],
    ["with a password", "https://a:b@cal.example.com/", /does not open/],
    ["to this machine", "https://127.0.0.1/", /private network/],
    ["to IPv6 loopback", "https://[::1]/", /private network/],
    ["to a number that means this machine", "https://2130706433/", /private network/],
    ["to a name on the local network", "https://nas.example.com/", /private network/],
    ["to a name with one local address", "https://mixed.example.com/", /private network/],
    ["to nonsense", "https://", /to nowhere/],
  ])("does not follow a redirect %s", async (_name, location, message) => {
    const { read, calls } = feed([redirect(location), new Response("x")], {
      hosts: {
        "cal.example.com": [PUBLIC],
        "nas.example.com": ["192.168.1.4"],
        "mixed.example.com": [PUBLIC, "10.0.0.1"],
      },
    });
    expect((await failure(read())).message).toMatch(message);
    expect(calls).toHaveLength(1);
  });

  it("gives up on endless redirects", async () => {
    const { read, calls } = feed(Array.from({ length: 9 }, () => redirect("/again")));
    expect((await failure(read())).message).toMatch(/too often/);
    expect(calls).toHaveLength(6);
  });

  it("asks nothing of a private address", async () => {
    const { read, calls } = feed([], { address: "https://192.168.0.1/cal.ics" });
    expect((await failure(read())).message).toMatch(/private network/);
    expect(calls).toEqual([]);
  });

  it("says when no address is stored", async () => {
    const { read } = feed([], { address: null });
    expect(await failure(read())).toMatchObject({ status: "unauthorized" });
  });

  it.each([
    [401, "unauthorized", /secret address/],
    [404, "error", /404: the address may have been replaced/],
    [500, "error", /answered 500$/],
  ])("explains a %i", async (status, kind, message) => {
    const err = await failure(feed([new Response(SECRET, { status })]).read());
    expect(err.status).toBe(kind);
    expect(err.message).toMatch(message);
  });

  it("waits as long as the server asks", async () => {
    const { read, calls, clock } = feed([
      new Response(null, { status: 429, headers: { "retry-after": "120" } }),
      new Response("x"),
    ]);
    expect(await failure(read())).toMatchObject({ status: "rate_limited", retryAfterMs: 120_000 });
    await clock.tick(60_000);
    expect(await failure(read())).toMatchObject({ retryAfterMs: 60_000 });
    expect(calls).toHaveLength(1);
    await clock.tick(60_000);
    await read();
  });

  it("keeps only the error code of a failed connection", async () => {
    const cause = Object.assign(new Error(ADDRESS), { code: "ECONNRESET" });
    const err = await failure(feed([new TypeError(ADDRESS, { cause })]).read());
    expect(err.message).toBe("could not reach the calendar's server (ECONNRESET)");
    const unknown = await failure(feed([], { hosts: {} }).read());
    expect(unknown.message).toBe("could not reach the calendar's server");
  });

  it("stops a download that is too large, and one that breaks off", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        sent++;
        c.enqueue(chunk);
      },
    });
    expect((await failure(feed([new Response(endless)]).read())).message).toMatch(/20 MB/);
    expect(sent).toBeLessThan(30);
    const broken = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(chunk);
      },
      pull(c) {
        c.error(new Error(ADDRESS));
      },
    });
    expect((await failure(feed([new Response(broken)]).read())).message).toMatch(/could not reach/);
  });

  it("passes the caller's abort on", async () => {
    const stop = new AbortController();
    stop.abort(new Error("stopped"));
    await expect(feed([]).read(stop.signal)).rejects.toThrow("stopped");
  });
});

describe("feedUrl", () => {
  it.each(["http://a.example.com/x", "file:///etc/passwd", "a.example.com/x", "", "webcal://"])(
    "refuses %j",
    (address) => {
      expect(() => feedUrl(address)).toThrow(/must start with/);
    },
  );
  it("refuses a password in the address", () => {
    expect(() => feedUrl("https://me:pw@a.example.com/")).toThrow(/user name or password/);
  });
});

describe("isPublicAddress", () => {
  it.each(["93.184.216.34", "172.32.0.1", "2606:4700::1111", "64:ff9b::5db8:d822"])(
    "%s is public",
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );
  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.31.255.255",
    "192.168.1.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:93.184.216.34",
    "fe80::1",
    "fe80::1%eth0",
    "fd00::1",
    "ff02::1",
    "2002:7f00:1::",
    "64:ff9b::7f00:1",
    "64:ff9b::c0a8:101",
    "example.com",
    "",
  ])("%j is not", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});
