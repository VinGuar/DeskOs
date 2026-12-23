import { describe, expect, it } from "vitest";
import { encodeRequest, LineSplitter, parseMessage } from "./protocol.ts";

describe("parseMessage", () => {
  it("reads ready, events, and replies", () => {
    expect(parseMessage('{"event":"ready","protocol":1,"pid":7}')).toEqual({
      type: "ready",
      pid: 7,
    });
    expect(parseMessage('{"event":"hotkey","hotkey":3}')).toEqual({ type: "hotkey", hotkey: 3 });
    expect(parseMessage('{"event":"displays"}')).toEqual({ type: "displays" });
    expect(parseMessage('{"id":2,"ok":true,"value":[1]}')).toEqual({
      type: "reply",
      id: 2,
      ok: true,
      value: [1],
    });
    expect(parseMessage('{"id":2,"ok":false,"error":"no","code":"gone","native":5}')).toEqual({
      type: "reply",
      id: 2,
      ok: false,
      error: "no",
      code: "gone",
      native: 5,
    });
    expect(parseMessage('{"id":2,"ok":false,"error":"no"}')).toEqual({
      type: "reply",
      id: 2,
      ok: false,
      error: "no",
    });
  });

  it("ignores anything else instead of throwing", () => {
    for (const line of [
      "WARNING: something a runtime said",
      "[1,2]",
      "null",
      '"text"',
      '{"event":"hotkey"}',
      '{"id":"x","ok":true}',
      '{"ok":false}',
      '{"id":1,"ok":false}',
    ]) {
      expect(parseMessage(line), line).toBeNull();
    }
  });
});

describe("encodeRequest", () => {
  it("writes one ASCII line, so the helper's input encoding cannot change it", () => {
    const line = encodeRequest(4, "launch", {
      file: "C:\\Dossiers\\caf\u00e9 \u{1F600}",
      id: 99,
      op: "x",
    });
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    expect(/^[\x20-\x7e]*\n$/.test(line)).toBe(true);
    expect(JSON.parse(line)).toEqual({
      file: "C:\\Dossiers\\caf\u00e9 \u{1F600}",
      id: 4,
      op: "launch",
    });
  });
});

describe("LineSplitter", () => {
  it("keeps partial lines for the next chunk and drops blank ones", () => {
    const s = new LineSplitter();
    expect(s.push('{"a"')).toEqual([]);
    expect(s.push(':1}\r\n\n{"b":2}\n{"c"')).toEqual(['{"a":1}', '{"b":2}']);
    expect(s.push(":3}\n")).toEqual(['{"c":3}']);
  });
});
