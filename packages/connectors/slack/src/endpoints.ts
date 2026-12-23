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
  slackTime,
  type User,
  userId,
  userSchema,
} from "./schemas.ts";

/** One GET: which method, and what comes back. Nothing here can write. */
export interface Endpoint<T> {
  readonly method: string;
  readonly query: Readonly<Record<string, string>>;
  /** The permissions it takes, for the message when one is missing. */
  readonly scopes: readonly string[];
  readonly schema: z.ZodType<T>;
}

/** Slack recommends no more than 200 at a time. */
const PER_PAGE = "200";
const LIST_SCOPES = ["channels:read", "groups:read", "im:read", "mpim:read"];
const READ_SCOPES = ["channels:history", "groups:history", "im:history", "mpim:history"];
const PEOPLE_SCOPES = ["users:read"];

/** Everything the endpoints below need. No search, no email addresses, nothing that writes. */
export const SLACK_SCOPES: readonly string[] = [...LIST_SCOPES, ...READ_SCOPES, ...PEOPLE_SCOPES];

/** Everything DeskOS asks Slack for. */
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

  user: (id: string): Endpoint<User> => ({
    method: "users.info",
    query: { user: valid(userId, id, "user id") },
    scopes: PEOPLE_SCOPES,
    schema: z.object({ user: userSchema }).transform((r) => r.user),
  }),
};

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
