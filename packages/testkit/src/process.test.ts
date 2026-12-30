import { expect, it } from "vitest";
import { spawnCapture } from "./process.ts";

it("takes a child that ends without reading its input", async () => {
  // More than a pipe holds, so the write is still going when the child ends.
  const input = "x".repeat(4 * 1024 * 1024);
  const r = await spawnCapture(process.execPath, ["-e", "process.exit(3)"], { input });
  expect(r).toMatchObject({ code: 3, timedOut: false });
});
