import {
  type OAuthClient,
  type OAuthSession,
  type SecretSlot,
  signIn,
} from "@deskos/connector-oauth";
import {
  type AuditActor,
  type AuditLog,
  type Clock,
  ConnectorFailure,
  CorruptSecretsError,
  SecretsLockedError,
} from "@deskos/core";

/** How a connector signs in through the owner's browser. */
export interface ConnectorSignIn {
  readonly client: OAuthClient;
  readonly scopes: readonly string[];
  readonly session: OAuthSession;
  /** Holds the sign-in the session reads. */
  readonly stored: SecretSlot;
  readonly clientSecret: SecretSlot;
  /** Sign-ins with the same grant end together at the service when one is revoked. Null: they do not. */
  readonly grant: string | null;
}

export interface SignInStatus {
  /** Counts up. A caller that waits for its own sign-in sees when another took its place. */
  readonly attempt: number;
  readonly state: "none" | "waiting" | "done" | "failed";
  /** Why it failed. */
  readonly detail: string | null;
  readonly has_client_secret: boolean;
  /** False when the service refuses one, so the owner must not be asked for it. */
  readonly takes_client_secret: boolean;
}

/** The sign-in could not even start. The message is for the owner. */
export class SignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInError";
  }
}

interface Attempt {
  readonly number: number;
  readonly abort: AbortController;
  state: "waiting" | "done" | "failed";
  detail: string | null;
  /** Never rejects. */
  finished: Promise<void>;
}

export interface SignInsOptions {
  audit: AuditLog;
  /**
   * True when a connector other than this one, in any workspace, still holds
   * a sign-in with this grant, so ending it at the service would end theirs.
   */
  othersHold: (grant: string, connectorId: string) => Promise<boolean>;
  /** Asks the connector how it is, unless it is turned off. */
  checkHealth: (connectorId: string) => Promise<void>;
  /** A new sign-in is stored. It may be another account's. */
  signedIn: (connectorId: string) => Promise<void>;
  /** The sign-in is gone here. */
  signedOut: (connectorId: string) => Promise<void>;
  clock?: Clock;
  onError: (err: unknown) => void;
}

/**
 * The browser sign-ins of one workspace's connectors. At most one per
 * connector is open: starting again ends the one before, whose page the owner
 * may have lost.
 */
export class SignIns {
  readonly #opts: SignInsOptions;
  readonly #methods = new Map<string, ConnectorSignIn>();
  readonly #attempts = new Map<string, Attempt>();
  #count = 0;

  constructor(opts: SignInsOptions) {
    this.#opts = opts;
  }

  add(connectorId: string, method: ConnectorSignIn): void {
    this.#methods.set(connectorId, method);
  }

  has(connectorId: string): boolean {
    return this.#methods.has(connectorId);
  }

  /** The connectors whose stored sign-in has this grant. One that does not open counts. */
  async holders(grant: string): Promise<string[]> {
    const ids: string[] = [];
    for (const [id, method] of this.#methods) {
      if (method.grant !== grant) continue;
      if ((await method.stored.get().catch(() => "")) !== null) ids.push(id);
    }
    return ids;
  }

  takesClientSecret(id: string): boolean {
    return this.#method(id).client.provider.noSecret === undefined;
  }

  async status(id: string): Promise<SignInStatus> {
    const { clientSecret } = this.#method(id);
    const has_client_secret = (await clientSecret.get()) !== null;
    const secret = { has_client_secret, takes_client_secret: this.takesClientSecret(id) };
    const attempt = this.#attempts.get(id);
    if (!attempt) return { attempt: 0, state: "none", detail: null, ...secret };
    const { number, state, detail } = attempt;
    return { attempt: number, state, detail, ...secret };
  }

  /** Starts one and returns the page to open. It goes on until `status` says otherwise. */
  async start(id: string, by: AuditActor): Promise<{ attempt: number; url: string }> {
    const method = this.#method(id);
    // Before the owner goes through the page: secrets that do not open would fail it at the end.
    await method.clientSecret.get();
    this.#attempts.get(id)?.abort.abort();
    const attempt: Attempt = {
      number: ++this.#count,
      abort: new AbortController(),
      state: "waiting",
      detail: null,
      finished: Promise.resolve(),
    };
    this.#attempts.set(id, attempt);
    const url = await new Promise<string>((resolve, reject) => {
      attempt.finished = this.#run(id, method, attempt, by, resolve);
      // Only matters when it ended before there was a page.
      attempt.finished.then(() => reject(new SignInError(attempt.detail ?? "it ended early")));
    });
    return { attempt: attempt.number, url };
  }

  async setClientSecret(id: string, value: string, by: AuditActor): Promise<void> {
    await this.#method(id).clientSecret.set(value);
    await this.#opts.audit.record({
      actor: by,
      action: "connector.client_secret_set",
      outcome: "ok",
      target: id,
    });
  }

  /**
   * Forgets the sign-in and the client secret here, and ends the sign-in at
   * the service when no other connector depends on it. Returns a line for the owner.
   */
  async signOut(id: string, by: AuditActor): Promise<string> {
    const method = this.#method(id);
    const running = this.#attempts.get(id);
    running?.abort.abort();
    await running?.finished;
    if (this.#attempts.get(id) === running) this.#attempts.delete(id);
    const { name, revokeUrl } = method.client.provider;
    // One that does not open is still there to be removed.
    const had = (await method.stored.get().catch(() => "")) !== null;
    const shared = method.grant !== null && (await this.#opts.othersHold(method.grant, id));
    let revoked = false;
    try {
      revoked = await method.session.signOut({ revoke: !shared });
    } catch (err) {
      // Gone here, but the service did not confirm.
      if (!ConnectorFailure.is(err)) throw err;
    }
    await method.clientSecret.delete();
    await this.#opts.audit.record({
      actor: by,
      action: "connector.signed_out",
      outcome: "ok",
      target: id,
      data: { revoked },
    });
    await this.#opts.signedOut(id);
    await this.#opts.checkHealth(id);
    if (!had) return "There was no sign-in to remove.";
    if (revoked) return "Signed out.";
    if (revokeUrl === null) {
      return `Signed out here. DeskOS stays listed in your ${name} account until you remove it there.`;
    }
    const why = shared
      ? `another connector uses the same ${name} project`
      : `${name} did not confirm the end of it`;
    return `Signed out here. DeskOS may still be listed in your ${name} account, because ${why}. You can remove it there.`;
  }

  /** Ends the open ones. */
  async close(): Promise<void> {
    const all = [...this.#attempts.values()];
    for (const a of all) a.abort.abort();
    await Promise.all(all.map((a) => a.finished));
  }

  async #run(
    id: string,
    method: ConnectorSignIn,
    attempt: Attempt,
    by: AuditActor,
    open: (url: string) => void,
  ): Promise<void> {
    const { audit, clock, onError } = this.#opts;
    const { signal } = attempt.abort;
    const { client, scopes, session } = method;
    const event = { actor: by, target: id };
    try {
      await audit.record({ ...event, action: "connector.sign_in_started", outcome: "ok" });
      const tokens = await signIn({ client, scopes, open, signal, ...(clock ? { clock } : {}) });
      signal.throwIfAborted();
      await session.save(tokens);
    } catch (err) {
      attempt.detail = signal.aborted ? "the sign-in was cancelled" : this.#describe(err);
      attempt.state = "failed";
      await audit
        .record({
          ...event,
          action: "connector.sign_in_failed",
          outcome: "error",
          data: { error: attempt.detail },
        })
        .catch(onError);
      return;
    }
    await audit
      .record({ ...event, action: "connector.signed_in", outcome: "ok", data: { scopes } })
      .catch(onError);
    await this.#opts.signedIn(id).catch(onError);
    // Not worth holding up a stop for: the sign-in is stored.
    const stopped = new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await Promise.race([this.#opts.checkHealth(id).catch(onError), stopped]);
    attempt.state = "done";
  }

  #describe(err: unknown): string {
    const known =
      ConnectorFailure.is(err) ||
      err instanceof SecretsLockedError ||
      err instanceof CorruptSecretsError;
    if (known) return err.message;
    this.#opts.onError(err);
    return "something went wrong in DeskOS, see its output";
  }

  #method(id: string): ConnectorSignIn {
    const method = this.#methods.get(id);
    if (!method) throw new Error(`connector ${id} has no sign-in`);
    return method;
  }
}
