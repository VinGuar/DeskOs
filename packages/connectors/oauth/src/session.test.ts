import { FakeClock } from "@deskos/testkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OAuthClient, type OAuthFetch } from "./client.ts";
import { FakeOAuth } from "./fake-oauth.ts";
import { OAuthSession, type SecretSlot } from "./session.ts";
import { signIn } from "./sign-in.ts";

const HOUR = 3_600_000;
const MINUTE = 60_000;

let fake: FakeOAuth;
beforeEach(async () => {
  fake = await new FakeOAuth().start();
});
afterEach(() => fake.stop());

class Slot implements SecretSlot {
  value: string | null = null;
  failSet = false;
  async get() {
    return this.value;
  }
  async set(value: string) {
    if (this.failSet) throw new Error("disk full");
    this.value = value;
  }
  async delete() {
    this.value = null;
  }
}

async function setup(opts: { fetch?: OAuthFetch; signedIn?: boolean } = {}) {
  const clock = new FakeClock();
  const slot = new Slot();
  const make = (clientId = "client-1", scopes = ["read"]) => {
    const client = new OAuthClient({
      provider: fake.provider,
      clientId,
      clock,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    });
    return { client, session: new OAuthSession({ client, scopes, slot, clock }) };
  };
  const { client, session } = make();
  if (opts.signedIn !== false) {
    const open = async (url: string) => void (await fetch(fake.approve(url)));
    await session.save(await signIn({ client, scopes: ["read"], open, clock }));
    fake.calls.length = 0;
  }
  return { clock, slot, session, client, make };
}

describe("OAuthSession", () => {
  it("has no token before anyone signs in", async () => {
    const { session } = await setup({ signedIn: false });
    expect(await session.token()).toBeNull();
    await session.signOut({ revoke: true });
    expect(fake.calls).toEqual([]);
  });

  it("reuses the token until shortly before it ends, then refreshes once for everyone", async () => {
    const { session, clock, slot, make } = await setup();
    expect(await session.token()).toBe("access-3");
    clock.advance(HOUR - 3 * MINUTE);
    expect(await session.token()).toBe("access-3");
    expect(fake.calls).toEqual([]);
    clock.advance(MINUTE);
    const all = await Promise.all([session.token(), session.token(), session.token()]);
    expect(all).toEqual(["access-4", "access-4", "access-4"]);
    expect(fake.calls).toEqual([
      {
        path: "/token",
        type: "application/x-www-form-urlencoded",
        form: { grant_type: "refresh_token", refresh_token: "refresh-2", client_id: "client-1" },
      },
    ]);
    // An answer without them leaves the refresh token and scopes as they were.
    expect(JSON.parse(slot.value ?? "")).toMatchObject({
      refresh_token: "refresh-2",
      scopes: ["read"],
      expires_at: clock.now() + HOUR,
    });
    // Another process start reads the same sign-in.
    expect(await make().session.token()).toBe("access-4");
  });

  it("keeps a replaced refresh token", async () => {
    fake.rotate = true;
    const { session, clock } = await setup();
    for (let i = 0; i < 3; i++) {
      clock.advance(HOUR);
      await session.token();
    }
    const used = fake.calls.map((c) => c.form.refresh_token);
    expect(new Set(used).size).toBe(3);
  });

  it("does not hand out a token whose replacement could not be saved", async () => {
    const { session, clock, slot } = await setup();
    clock.advance(HOUR - MINUTE);
    slot.failSet = true;
    await expect(session.token()).rejects.toThrow("disk full");
  });

  it("gets another token when the service refused this one, once per token", async () => {
    const { session } = await setup();
    const [a, b] = await Promise.all([
      session.token({ refused: "access-3" }),
      session.token({ refused: "access-3" }),
    ]);
    expect([a, b]).toEqual(["access-4", "access-4"]);
    expect(fake.calls).toHaveLength(1);
  });

  it("rides out a short outage while the old token still works", async () => {
    const { session, clock } = await setup();
    clock.advance(HOUR - MINUTE);
    fake.next.push({ status: 503, body: "down" }, { status: 503, body: "down" });
    expect(await session.token()).toBe("access-3");
    await expect(session.token({ refused: "access-3" })).rejects.toMatchObject({
      status: "error",
      message: "Fake answered 503 to a sign-in request",
    });
    clock.advance(MINUTE);
    fake.next.push({ status: 503, body: "down" });
    await expect(session.token()).rejects.toMatchObject({ status: "error" });
    expect(await session.token()).toBe("access-4");
  });

  it("asks for a new sign-in after the service ended this one, without asking again", async () => {
    const { session, clock, client } = await setup();
    clock.advance(HOUR);
    fake.next.push({ status: 400, body: { error: "invalid_grant" } });
    for (let i = 0; i < 3; i++) {
      await expect(session.token()).rejects.toMatchObject({
        status: "unauthorized",
        code: "invalid_grant",
        message: "the Fake sign-in has ended: sign in again",
      });
    }
    expect(fake.calls).toHaveLength(1);
    const open = async (url: string) => void (await fetch(fake.approve(url)));
    await session.save(await signIn({ client, scopes: ["read"], open, clock }));
    expect(await session.token()).toMatch(/^access-/);
  });

  it("ends with the access token when there is no refresh token", async () => {
    const { session, clock, slot } = await setup();
    slot.value = JSON.stringify({ ...JSON.parse(slot.value ?? ""), refresh_token: null });
    expect(await session.token()).toBe("access-3");
    clock.advance(HOUR);
    await expect(session.token()).rejects.toMatchObject({ status: "unauthorized" });
    expect(fake.calls).toEqual([]);
  });

  it("never refreshes a token without an end", async () => {
    fake.expiresIn = undefined;
    const { session, clock } = await setup();
    clock.advance(1000 * HOUR);
    expect(await session.token()).toBe("access-3");
  });

  it("refuses a sign-in for another client, for fewer scopes, or one it cannot read", async () => {
    const { slot, make } = await setup();
    const { session: other } = make("client-2");
    await expect(other.token()).rejects.toThrow("another Fake client id");
    const { session: wider } = make("client-1", ["read", "more"]);
    await expect(wider.token()).rejects.toThrow("does not allow what this connector needs");
    slot.value = "{broken";
    await expect(other.token()).rejects.toMatchObject({ status: "unauthorized" });
    await other.signOut({ revoke: true });
    expect(slot.value).toBeNull();
    expect(fake.calls).toEqual([]);
  });

  it("notices when a refresh comes back with fewer scopes", async () => {
    const { session, clock } = await setup();
    clock.advance(HOUR);
    fake.next.push({
      status: 200,
      body: { access_token: "a", token_type: "bearer", expires_in: 60, scope: "other" },
    });
    await expect(session.token()).rejects.toMatchObject({ status: "unauthorized" });
  });

  it("signs out here, and at the service only when asked", async () => {
    const { session, slot, make } = await setup();
    const kept = slot.value;
    await session.signOut({ revoke: false });
    expect(slot.value).toBeNull();
    expect(fake.calls).toEqual([]);
    slot.value = kept;
    await session.signOut({ revoke: true });
    expect(fake.calls.map((c) => [c.path, c.form])).toEqual([["/revoke", { token: "refresh-2" }]]);
    // Already ended at the service: nothing left to do.
    slot.value = kept;
    await make().session.signOut({ revoke: true });
    // The local copy goes even when the service cannot be told.
    slot.value = kept;
    fake.next.push({ status: 500, body: {} });
    await expect(session.signOut({ revoke: true })).rejects.toMatchObject({ status: "error" });
    expect(slot.value).toBeNull();
  });

  it("ends at the service a sign-in that allows less than the connector now needs", async () => {
    const { slot, make } = await setup();
    const { session: wider } = make("client-1", ["read", "more"]);
    expect(await wider.signOut({ revoke: true })).toBe(true);
    expect(fake.calls.map((c) => [c.path, c.form])).toEqual([["/revoke", { token: "refresh-2" }]]);
    expect(slot.value).toBeNull();
  });

  it("a refresh under way does not bring back a removed sign-in", async () => {
    const { session, clock, slot } = await setup();
    clock.advance(HOUR);
    await Promise.all([session.token(), session.signOut({ revoke: false })]);
    expect(slot.value).toBeNull();
    expect(await session.token()).toBeNull();
  });
});
