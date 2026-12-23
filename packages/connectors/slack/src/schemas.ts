import { z } from "zod";

/** Only the fields DeskOS reads; Slack sends many more, and they are dropped. All text in them is untrusted. */

/** A message's time in seconds, and its id within the conversation. Kept as text: a number would lose digits. */
export const slackTime = z.string().regex(/^\d{1,12}\.\d{6}$/);
export const conversationId = z.string().regex(/^[CDG][A-Z0-9]{2,30}$/);
export const userId = z.string().regex(/^[UW][A-Z0-9]{2,30}$/);

/** The workspace's own address, which links to its messages start with. */
const workspaceUrl = z.string().regex(/^https:\/\/(?:[a-z0-9-]+\.)+slack\.com\/$/);

export const identitySchema = z.object({
  user_id: userId,
  team_id: z.string().min(1),
  /** Missing when it is not an address on slack.com: then there are no links, but all else works. */
  url: workspaceUrl.optional().catch(undefined),
});
export type Identity = z.output<typeof identitySchema>;

const text = z
  .string()
  .nullish()
  .transform((v) => v ?? "");
const flag = z
  .boolean()
  .nullish()
  .transform((v) => v ?? false);

export const conversationSchema = z.object({
  id: conversationId,
  /** Empty for a direct message. */
  name: text,
  is_im: flag,
  is_mpim: flag,
  is_private: flag,
  /** The other person in a direct message. */
  user: z.string().optional(),
});
export type Conversation = z.output<typeof conversationSchema>;

/** Parts that are not as expected are left out: they must not cost the whole page. */
const list = <T>(item: z.ZodType<T>) =>
  z
    .array(item.nullable().catch(null))
    .nullish()
    .catch(null)
    .transform((v) => (v ?? []).filter((x) => x !== null));
/** Slack writes text as a string in some places and as `{ text }` in others. */
const anyText = z
  .union([z.string(), z.object({ text: z.string() }).transform((v) => v.text)])
  .nullish()
  .catch(null)
  .transform((v) => v ?? "");

const attachmentSchema = z.object({
  pretext: anyText,
  title: anyText,
  text: anyText,
  /** Plain words for programs that cannot show the rest. */
  fallback: anyText,
  /** Set on previews Slack adds for links in the text. */
  from_url: anyText,
});
const blockSchema = z.object({
  text: anyText,
  fields: list(anyText),
  elements: list(z.object({ text: anyText })),
});

export const messageSchema = z.object({
  type: z.string(),
  /** Missing on an ordinary message; `channel_join`, `bot_message`, and others. */
  subtype: z.string().optional(),
  ts: slackTime,
  /** Not always there: bots can post without a user. Can be a bot's id. */
  user: z.string().optional(),
  username: z.string().optional(),
  bot_id: z.string().optional(),
  text,
  /** The first message of the thread. Equal to `ts` on that message itself. */
  thread_ts: slackTime.optional(),
  /** On the first message of a thread only. */
  reply_count: z.number().optional(),
  latest_reply: slackTime.optional(),
  edited: z.object({ ts: slackTime }).optional(),
  hidden: flag,
  /** Bots put what they say here, at times with an empty `text`. */
  attachments: list(attachmentSchema),
  blocks: list(blockSchema),
  files: list(z.object({ name: anyText })),
});
export type Message = z.output<typeof messageSchema>;

export const userSchema = z.object({
  id: userId,
  /** The short account name. */
  name: text,
  is_bot: flag,
  profile: z
    .object({ display_name: text, real_name: text })
    .nullish()
    .transform((v) => v ?? { display_name: "", real_name: "" }),
});
export type User = z.output<typeof userSchema>;

/** Slack can send fewer items than asked for, or none, and still have more: only `next` tells. */
export interface Page<T> {
  readonly items: readonly T[];
  /** Null on the last page. */
  readonly next: string | null;
}

const nextCursor = z
  .object({ next_cursor: z.string().nullish() })
  .nullish()
  .transform((v) => v?.next_cursor || null);

export const conversationPageSchema = z
  .object({ channels: z.array(conversationSchema), response_metadata: nextCursor })
  .transform((r): Page<Conversation> => ({ items: r.channels, next: r.response_metadata }));

export const messagePageSchema = z
  .object({ messages: z.array(messageSchema), response_metadata: nextCursor })
  .transform((r): Page<Message> => ({ items: r.messages, next: r.response_metadata }));

/** What Slack says about a message it took. */
export const postedSchema = z.object({ channel: conversationId, ts: slackTime });
export type Posted = z.output<typeof postedSchema>;
