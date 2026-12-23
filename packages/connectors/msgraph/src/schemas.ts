import { z } from "zod";

/** Only the fields DeskOS reads. Everything else is dropped here. Graph sends null for "none". */

export const GRAPH = "https://graph.microsoft.com";
const MAX_LINK = 8192;

/**
 * An address Graph gave for the next page or the next round. Its contents are
 * Microsoft's business, but the token goes there, so it has to be Graph's own.
 */
export const graphLink = z
  .string()
  .max(MAX_LINK)
  .refine(isGraphLink, { message: "not a Graph address" });

function isGraphLink(link: string): boolean {
  if (!URL.canParse(link)) return false;
  const { origin, pathname, username, password } = new URL(link);
  return origin === GRAPH && pathname.startsWith("/v1.0/") && username === "" && password === "";
}

/** One page of a delta query: `next` leads to the following page, `delta` starts the next round. */
export type DeltaPage<T> = { readonly items: T[] } & (
  | { readonly next: string; readonly delta?: never }
  | { readonly delta: string; readonly next?: never }
);

function deltaPage<T>(item: z.ZodType<T>): z.ZodType<DeltaPage<T>> {
  return z
    .object({
      value: z.array(item),
      "@odata.nextLink": graphLink.optional(),
      "@odata.deltaLink": graphLink.optional(),
    })
    .transform((page, ctx): DeltaPage<T> => {
      const { value: items, "@odata.nextLink": next, "@odata.deltaLink": delta } = page;
      if (next !== undefined && delta === undefined) return { items, next };
      if (delta !== undefined && next === undefined) return { items, delta };
      // With neither, a round could not go on or end. Never both, says Microsoft.
      ctx.addIssue({ code: "custom", path: ["@odata.nextLink"], message: "one link expected" });
      return z.NEVER;
    });
}

const text = z.string().nullish();
const personSchema = z
  .object({ emailAddress: z.object({ name: text, address: text }).nullish() })
  .nullish();
const peopleSchema = z.array(personSchema).nullish();

/**
 * A message as a delta query gives it. After the first round it may hold only
 * what changed, and a removed one holds only its id and `@removed`.
 */
const messageSchema = z.object({
  id: z.string().min(1).max(1024),
  /** Deleted, or moved to another folder: Graph says "deleted" for both. */
  "@removed": z.object({ reason: text }).optional(),
  conversationId: text,
  internetMessageId: text,
  subject: text,
  from: personSchema,
  toRecipients: peopleSchema,
  ccRecipients: peopleSchema,
  replyTo: peopleSchema,
  receivedDateTime: text,
  sentDateTime: text,
  isDraft: z.boolean().nullish(),
  isRead: z.boolean().nullish(),
  hasAttachments: z.boolean().nullish(),
  bodyPreview: text,
  body: z.object({ contentType: text, content: text }).nullish(),
  webLink: text,
});
export type GraphMessage = z.output<typeof messageSchema>;
/** What to ask for: Graph sends the id anyway, and `@removed` is no property. */
export const MESSAGE_FIELDS = Object.keys(messageSchema.shape).filter(
  (name) => name !== "id" && !name.startsWith("@"),
);

export const messagePageSchema = deltaPage(messageSchema);
