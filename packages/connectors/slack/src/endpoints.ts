import { z } from "zod";
import {
  type Conversation,
  conversationId,
  conversationPageSchema,
  type Identity,
  identitySchema,
  type Message,
  messagePageSchema,
  type Page,
  type Posted,
  postedSchema,
  slackTime,
  type User,
  userId,
  userSchema,
} from "./schemas.ts";

/** One GET: which method, and what comes back. For writing, see `Write`. */
export interface Endpoint<T> {
  readonly method: string;
  readonly query: Readonly<Record<string, string>>;
  /** The permissions it takes, for the message when one is missing. */
  readonly scopes: readonly string[];
  readonly schema: z.ZodType<T>;
}

/** One POST: what is sent where. Only a client made with `writes` takes it. */
export interface Write<T> {
  readonly method: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly scopes: readonly string[];
  readonly schema: z.ZodType<T>;
}

/** Slack recommends no more than 200 at a time. */
const PER_PAGE = "200";
const LIST_SCOPES = ["channels:read", "groups:read", "im:read", "mpim:read"];
const READ_SCOPES = ["channels:history", "groups:history", "im:history", "mpim:history"];
const PEOPLE_SCOPES = ["users:read"];

/** What sending takes on top. Asked for only when the config turns it on. */
export const SLACK_WRITE_SCOPES: readonly string[] = ["chat:write"];

/** Everything the endpoints below need. No search, no email addresses, nothing that writes. */
export const SLACK_SCOPES: readonly string[] = [...LIST_SCOPES, ...READ_SCOPES, ...PEOPLE_SCOPES];

/** Everything DeskOS reads from Slack. */
export const endpoints = {
  /** Who the token belongs to. */
  identity: (): Endpoint<Identity> => ({
    method: "auth.test",
    query: {},
    scopes: [],
    schema: identitySchema,
  }),

  /** Channels, groups, and direct messages the owner is in, without archived ones. */
  conversations: (page?: string): Endpoint<Page<Conversation>> => ({
    method: "users.conversations",
    query: {
      types: "public_channel,private_channel,mpim,im",
      exclude_archived: "true",
      limit: PER_PAGE,
      ...cursor(page),
    },
    scopes: LIST_SCOPES,
    schema: conversationPageSchema,
  }),

  /**
   * Messages after `after`, latest first. Replies in threads are not in it
   * (unless also sent to the channel), only the messages they answer.
   */
  history: (
    conversation: string,
    opts: { after?: string; page?: string } = {},
  ): Endpoint<Page<Message>> => ({
    method: "conversations.history",
    query: {
      channel: valid(conversationId, conversation, "conversation id"),
      limit: PER_PAGE,
      ...oldest(opts.after),
      ...cursor(opts.page),
    },
    scopes: READ_SCOPES,
    schema: messagePageSchema,
  }),

  /** One thread, oldest first. `thread` is the time of its first message. */
  replies: (
    conversation: string,
    thread: string,
    opts: { after?: string; page?: string } = {},
  ): Endpoint<Page<Message>> => ({
    method: "conversations.replies",
    query: {
      channel: valid(conversationId, conversation, "conversation id"),
      ts: valid(slackTime, thread, "message time"),
      limit: PER_PAGE,
      ...oldest(opts.after),
      ...cursor(opts.page),
    },
    scopes: READ_SCOPES,
    schema: messagePageSchema,
  }),

  /** One message that is in no thread or began one, as the first of its thread. */
  message: (conversation: string, ts: string): Endpoint<Page<Message>> => ({
    method: "conversations.replies",
    query: {
      channel: valid(conversationId, conversation, "conversation id"),
      ts: valid(slackTime, ts, "message time"),
      limit: "1",
    },
    scopes: READ_SCOPES,
    schema: messagePageSchema,
  }),

  user: (id: string): Endpoint<User> => ({
    method: "users.info",
    query: { user: valid(userId, id, "user id") },
    scopes: PEOPLE_SCOPES,
    schema: z.object({ user: userSchema }).transform((r) => r.user),
  }),
};

/** Everything DeskOS can send to Slack. */
export const writes = {
  /**
   * A message as the owner, or a reply in the thread `thread` began. The text
   * is shown as it is: it cannot notify anyone or hide where a link leads, and
   * Slack adds no previews of links.
   */
  message: (conversation: string, text: string, thread?: string): Write<Posted> => ({
    method: "chat.postMessage",
    body: {
      channel: valid(conversationId, conversation, "conversation id"),
      text: escapeText(text),
      ...(thread === undefined ? {} : { thread_ts: valid(slackTime, thread, "message time") }),
      unfurl_links: false,
      unfurl_media: false,
    },
    scopes: SLACK_WRITE_SCOPES,
    schema: postedSchema,
  }),
};

/** Slack reads commands and links from `<...>`, so these three are written another way. */
export const escapeText = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function valid(schema: z.ZodType<string>, value: string, what: string): string {
  if (!schema.safeParse(value).success) {
    throw new Error(`not a Slack ${what}: ${JSON.stringify(value)}`);
  }
  return value;
}

function oldest(after: string | undefined): Record<string, string> {
  return after === undefined ? {} : { oldest: valid(slackTime, after, "message time") };
}

function cursor(page: string | undefined): Record<string, string> {
  return page === undefined ? {} : { cursor: page };
}
