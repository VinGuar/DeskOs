/** Where a service's sign-in lives. Sources: DECISIONS.md "Verified external facts". */
export interface OAuthProvider {
  readonly id: string;
  /** For messages. */
  readonly name: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  /** Null when the service has no way to revoke a token. */
  readonly revokeUrl: string | null;
  /** Extra parameters for the sign-in page. Cannot replace the standard ones. */
  readonly authorizeParams: Readonly<Record<string, string>>;
  /** The name of this machine in the redirect address. Default: 127.0.0.1. */
  readonly redirectHost?: "localhost";
  /** Set when desktop apps must not send a client secret: what to check when the client id is refused. */
  readonly noSecret?: string;
  /** The service wants the scopes on a refresh too. */
  readonly scopesOnRefresh?: true;
  /** Which of the scopes asked for were allowed, when the answer spells them in its own way. */
  readonly readScopes?: (answer: {
    granted: readonly string[];
    asked: readonly string[];
    /** There is a refresh token. */
    lasting: boolean;
  }) => string[];
}

/**
 * Revoking one Google token ends every sign-in of that account to the same
 * Google Cloud project, so other connectors on the same client lose theirs too.
 */
export const GOOGLE: OAuthProvider = {
  id: "google",
  name: "Google",
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  revokeUrl: "https://oauth2.googleapis.com/revoke",
  // Without both, a repeated sign-in may come back without a refresh token.
  authorizeParams: { access_type: "offline", prompt: "consent" },
};

/** Microsoft names a scope with or without this in front. Its own example has it percent-encoded. */
const GRAPH_PREFIX = /^https(?::|%3a)(?:\/|%2f){2}graph\.microsoft\.com(?:\/|%2f)/i;
const OFFLINE = "offline_access";

/**
 * Microsoft accounts. `tenant` says who may sign in: `common` (everyone),
 * `organizations`, `consumers` (personal accounts), or one organization's id or
 * domain, which an app registered for a single organization needs.
 */
export function microsoft(tenant = "common"): OAuthProvider {
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(tenant)) {
    throw new Error("that is not a Microsoft tenant");
  }
  const base = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0`;
  return {
    id: "microsoft",
    name: "Microsoft",
    authorizeUrl: `${base}/authorize`,
    tokenUrl: `${base}/token`,
    // The owner removes DeskOS in their Microsoft account instead.
    revokeUrl: null,
    // Without it a browser that is already signed in picks the account by itself.
    authorizeParams: { prompt: "select_account", response_mode: "query" },
    // The portal's form does not take http://127.0.0.1, and only for localhost is any port fine.
    redirectHost: "localhost",
    noSecret:
      'check the id, that the app allows this kind of account, and that http://localhost is listed under "Mobile and desktop applications"',
    scopesOnRefresh: true,
    readScopes: ({ granted, asked, lasting }) => {
      const names = new Set(granted.map((s) => s.replace(GRAPH_PREFIX, "").toLowerCase()));
      // Never listed in the answer: the refresh token itself is the sign.
      return asked.filter((s) => (s === OFFLINE ? lasting : names.has(s.toLowerCase())));
    },
  };
}
