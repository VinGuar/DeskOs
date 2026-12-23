import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { challengeFor } from "./pkce.ts";
import type { OAuthProvider } from "./providers.ts";

interface Grant {
  clientId: string;
  redirectUri: string;
  challenge: string;
  scope: string;
}

/**
 * A scripted sign-in service on this machine, for tests. Checks what a real
 * one checks: client, redirect address, PKCE, single-use codes and tokens.
 */
export class FakeOAuth {
  /** Every POST, in order. */
  readonly calls: { path: string; form: Record<string, string>; type: string }[] = [];
  /** Answers the next POSTs with these instead. */
  readonly next: { status: number; body: unknown; headers?: Record<string, string> }[] = [];
  secret: string | null = null;
  /** Replace the refresh token on every refresh and refuse the old one. */
  rotate = false;
  expiresIn: number | undefined = 3600;
  /** What the owner allows. Null: everything asked. */
  allow: string | null = null;
  readonly #codes = new Map<string, Grant>();
  readonly #refresh = new Map<string, Grant>();
  readonly #server = createServer((req, res) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      text += chunk;
    });
    req.on("end", () => {
      const form = Object.fromEntries(new URLSearchParams(text));
      const path = req.url ?? "";
      this.calls.push({ path, form, type: req.headers["content-type"] ?? "" });
      const { status, body, headers } = this.next.shift() ?? this.#answer(path, form);
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  });
  #count = 0;
  #base = "";

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    this.#base = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  get provider(): OAuthProvider {
    return {
      id: "fake",
      name: "Fake",
      authorizeUrl: `${this.#base}/authorize`,
      tokenUrl: `${this.#base}/token`,
      revokeUrl: `${this.#base}/revoke`,
      authorizeParams: { prompt: "consent", state: "never used" },
    };
  }

  /** The owner allows it on the sign-in page: where the browser is sent next. */
  approve(authorizeUrl: string): string {
    const params = new URL(authorizeUrl).searchParams;
    const need = (name: string) => {
      const value = params.get(name);
      if (value === null) throw new Error(`the sign-in address has no ${name}`);
      return value;
    };
    if (need("response_type") !== "code" || need("code_challenge_method") !== "S256") {
      throw new Error("not a code sign-in with PKCE");
    }
    const code = this.#name("code");
    this.#codes.set(code, {
      clientId: need("client_id"),
      redirectUri: need("redirect_uri"),
      challenge: need("code_challenge"),
      scope: this.allow ?? need("scope"),
    });
    return `${need("redirect_uri")}/?${new URLSearchParams({ state: need("state"), code })}`;
  }

  #answer(
    path: string,
    form: Record<string, string>,
  ): { status: number; body: unknown; headers?: Record<string, string> } {
    const refuse = (error: string) => ({
      status: 400,
      body: { error, error_description: "service text" },
    });
    if (path === "/revoke") {
      return this.#refresh.delete(form.token ?? "")
        ? { status: 200, body: {} }
        : refuse("invalid_token");
    }
    if (path !== "/token") return { status: 404, body: {} };
    if (this.secret !== null && form.client_secret === undefined) return refuse("invalid_request");
    if (this.secret !== null && form.client_secret !== this.secret) return refuse("invalid_client");
    if (form.grant_type === "refresh_token") {
      const old = form.refresh_token ?? "";
      const grant = this.#refresh.get(old);
      if (!grant || grant.clientId !== form.client_id) return refuse("invalid_grant");
      if (!this.rotate) return this.#tokens({});
      this.#refresh.delete(old);
      return this.#tokens({ refresh_token: this.#issue(grant) });
    }
    const code = form.code ?? "";
    const grant = this.#codes.get(code);
    this.#codes.delete(code);
    const good =
      grant?.clientId === form.client_id &&
      grant?.redirectUri === form.redirect_uri &&
      grant?.challenge === challengeFor(form.code_verifier ?? "");
    if (!grant || !good) return refuse("invalid_grant");
    return this.#tokens({ refresh_token: this.#issue(grant), scope: grant.scope });
  }

  #tokens(extra: Record<string, string>): { status: number; body: unknown } {
    return {
      status: 200,
      body: {
        access_token: this.#name("access"),
        token_type: "Bearer",
        ...(this.expiresIn === undefined ? {} : { expires_in: this.expiresIn }),
        ...extra,
        something_new: true,
      },
    };
  }

  #issue(grant: Grant): string {
    const token = this.#name("refresh");
    this.#refresh.set(token, grant);
    return token;
  }

  #name(kind: string): string {
    this.#count++;
    return `${kind}-${this.#count}`;
  }
}
