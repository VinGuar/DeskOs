/**
 * What a `chat.message` item holds, whichever connector it comes from, so that
 * readers need one shape only. All of it is untrusted.
 */
export interface ChatMessageData {
  readonly id: string;
  readonly from?: { readonly id?: string; readonly name: string };
  /** The channel, group, or person it was exchanged with. */
  readonly channel?: string;
  readonly text: string;
  /** `text` is only the beginning. */
  readonly text_cut?: true;
  /** Names of attached files. */
  readonly files?: readonly string[];
  /** The id of the message that started the thread, on replies. */
  readonly thread_id?: string;
  readonly link?: string;
  /** In a direct or group message, not a channel. */
  readonly direct?: true;
  /** The owner wrote it. */
  readonly from_me?: true;
  /** It names the owner. */
  readonly mentions_me?: true;
  /** The owner handed it over, so it can be a whole conversation. */
  readonly manual_source?: true;
}
