import { z } from "zod";
import { conversationId, slackTime } from "./schemas.ts";

/** Conversations a cursor remembers as owed. More start from the usual point again. */
export const MAX_OWED = 50;

/** Where a round is: which conversation, and how far into it. */
const roundSchema = z.object({
  /** When the round began. The next one goes on from about there. */
  upto: slackTime,
  /** The conversation being read. Those with smaller ids are done. */
  chat: conversationId.optional(),
  /** The page of its messages, from the second on. */
  page: z.string().min(1).max(3000).optional(),
  /** Slack refused a page once already, so the conversation was started over. */
  again: z.literal(true).optional(),
  /** The last message of the page that was handled. */
  done: slackTime.optional(),
  /** Set while the thread under `done` is read: its last reply handled. */
  reply: slackTime.optional(),
});
export type Round = z.output<typeof roundSchema>;

const cursorSchema = z.object({
  v: z.literal(1),
  /** Stands for the account and the selected channels: with others, reading starts over. */
  scope: z.string().min(1).max(64),
  /** What came or changed after this is wanted. */
  since: slackTime,
  /** Missing between rounds. */
  round: roundSchema.optional(),
  /**
   * Conversations passed over because Slack kept failing on them, and what
   * they still owe from. Kept here, so a restart does not lose them.
   */
  owed: z
    .record(conversationId, slackTime)
    .refine((owed) => Object.keys(owed).length <= MAX_OWED)
    .optional(),
});
export type SlackCursor = z.output<typeof cursorSchema>;

/** Null for anything unreadable: starting over repeats messages, which ingestion allows. */
export function decodeCursor(text: string | null): SlackCursor | null {
  if (text === null) return null;
  try {
    return cursorSchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}
