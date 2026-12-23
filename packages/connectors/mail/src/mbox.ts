/** Of one message, attachments included. Mail services take less. */
export const MAX_MAIL_BYTES = 50 * 1024 * 1024;

/** Enough of a line to tell what it is. */
const HEAD = 200;
const NEWLINE = 10;

export interface FoundMail {
  /** Where its first line begins in the file, in bytes. */
  readonly start: number;
  /** Where the next message begins, or the file ends. Reading can go on from here. */
  readonly end: number;
  /** Null: larger than the limit. */
  readonly bytes: Buffer | null;
}

/**
 * The messages in an mbox file, which many mail programs and Google Takeout
 * export. Files can be many gigabytes, so it holds one message at a time.
 * What stands before the first message is skipped: another kind of file has none.
 * `at` is where in the file the chunks begin, at the start of a message.
 */
export async function* readMbox(
  chunks: AsyncIterable<Uint8Array>,
  { at = 0, maxBytes = MAX_MAIL_BYTES }: { at?: number; maxBytes?: number } = {},
): AsyncGenerator<FoundMail> {
  let position = at;
  let start = -1;
  let message = new Collected(maxBytes);
  let atLineStart = true;
  let afterEmpty = true;
  // The beginning of a line whose rest is in the next chunk. Always short.
  let pending: Buffer = Buffer.alloc(0);

  function* take(chunk: Buffer, isLast: boolean): Generator<FoundMail> {
    for (let from = 0; from < chunk.length; ) {
      const newline = chunk.indexOf(NEWLINE, from);
      const to = newline === -1 ? chunk.length : newline + 1;
      if (atLineStart && newline === -1 && to - from < HEAD && !isLast) {
        pending = Buffer.from(chunk.subarray(from));
        return;
      }
      let piece = chunk.subarray(from, to);
      if (atLineStart) {
        const head = piece.toString("latin1", 0, HEAD);
        if (afterEmpty && isSeparator(head)) {
          if (start !== -1) yield { start, end: position, bytes: message.done() };
          start = position;
          message = new Collected(maxBytes);
        }
        afterEmpty = /^\r?\n$/.test(head);
        // Exporting put a mark before such lines, so that they do not look like a new message.
        if (/^>+From /.test(head)) piece = piece.subarray(1);
      }
      if (start !== -1) message.add(piece);
      position += to - from;
      atLineStart = newline !== -1;
      from = to;
    }
  }

  for await (const chunk of chunks) {
    const all = Buffer.concat([pending, chunk]);
    pending = Buffer.alloc(0);
    yield* take(all, false);
  }
  yield* take(pending, true);
  if (start !== -1) yield { start, end: position, bytes: message.done() };
}

/** The date stands as C writes it. Google Takeout puts a zone before the year. */
const SEPARATOR =
  /^From (?:\s*$|.*\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} {1,2}\d{1,2} \d{1,2}:\d\d.*\b\d{4}\b)/;

/** `From sam@example.com Wed Dec 23 03:52:00 2026`. Some programs write only `From `. */
function isSeparator(head: string): boolean {
  return SEPARATOR.test(head);
}

/** Bytes put together without a copy per piece. */
class Collected {
  #bytes: Buffer = Buffer.alloc(0);
  #length = 0;
  #isOver = false;
  readonly #max: number;

  constructor(max: number) {
    this.#max = max;
  }

  add(piece: Buffer): void {
    const length = this.#length + piece.length;
    if (this.#isOver || length > this.#max) {
      this.#isOver = true;
      this.#bytes = Buffer.alloc(0);
      return;
    }
    if (length > this.#bytes.length) {
      const larger = Buffer.alloc(Math.max(length, this.#bytes.length * 2, 4096));
      this.#bytes.copy(larger, 0, 0, this.#length);
      this.#bytes = larger;
    }
    piece.copy(this.#bytes, this.#length);
    this.#length = length;
  }

  done(): Buffer | null {
    return this.#isOver ? null : this.#bytes.subarray(0, this.#length);
  }
}
