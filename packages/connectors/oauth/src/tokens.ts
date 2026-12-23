import { z } from "zod";

/** Printable ASCII without spaces: what fits in a header. */
export const tokenText = z
  .string()
  .max(16_384)
  .regex(/^[!-~]+$/);

/** What is kept, sealed, for one signed-in connector. */
export const tokenSetSchema = z.object({
  version: z.literal(1),
  provider: z.string().min(1),
  /** Refresh tokens only work for the client they were issued to. */
  client_id: z.string().min(1),
  access_token: tokenText,
  /** Epoch milliseconds. Null: the service did not say. */
  expires_at: z.number().int().nullable(),
  refresh_token: tokenText.nullable(),
  /** What the owner allowed, which can be less than what was asked. */
  scopes: z.array(z.string()),
});
export type TokenSet = z.output<typeof tokenSetSchema>;
