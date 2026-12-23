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
