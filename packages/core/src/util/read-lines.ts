/** Longest line kept; the rest of a longer line is dropped and the line marked truncated. */
export const MAX_LINE_BYTES = 1024 * 1024;

/** Splits a stream into lines without holding more than one line (capped) in memory. */
export function readLines(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string, truncated: boolean) => void,
): Promise<void> {
  return new Promise((resolve) => {
    if (!stream) {
      resolve();
      return;
    }
    let pending: Buffer[] = [];
    let size = 0;
    let truncated = false;
    const flush = () => {
      onLine(Buffer.concat(pending).toString("utf8").replace(/\r$/, ""), truncated);
      pending = [];
      size = 0;
      truncated = false;
    };
    stream.on("data", (chunk: Buffer) => {
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] !== 10) continue;
        add(chunk.subarray(start, i));
        flush();
        start = i + 1;
      }
      add(chunk.subarray(start));
    });
    const add = (piece: Buffer) => {
      if (piece.length === 0) return;
      const room = MAX_LINE_BYTES - size;
      if (room <= 0) {
        truncated = true;
        return;
      }
      if (piece.length > room) {
        truncated = true;
        pending.push(piece.subarray(0, room));
        size = MAX_LINE_BYTES;
        return;
      }
      pending.push(piece);
      size += piece.length;
    };
    const end = () => {
      if (size > 0 || truncated) flush();
      resolve();
    };
    stream.on("end", end);
    stream.on("error", end);
  });
}
