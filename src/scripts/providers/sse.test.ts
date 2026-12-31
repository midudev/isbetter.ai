import { describe, expect, it } from "bun:test";
import { decodeSSEText, SSEDecoder } from "./sse";

describe("SSEDecoder", () => {
  it("preserves partial frames between chunks", () => {
    const decoder = new SSEDecoder();
    expect(decoder.push('data: {"choices":[{"delta":{"content":"hel')).toEqual([]);
    expect(decoder.push('lo"}}]}\n\n')).toEqual([
      { event: "message", data: '{"choices":[{"delta":{"content":"hello"}}]}' },
    ]);
  });

  it("flushes a final event without a trailing newline", () => {
    expect(decodeSSEText('event: message\ndata: {"usage":{"total_tokens":4}}')).toEqual([
      { event: "message", data: '{"usage":{"total_tokens":4}}' },
    ]);
  });

  it("joins multiple data lines and ignores comments", () => {
    expect(decodeSSEText(": keepalive\nevent: update\ndata: first\ndata: second\n\n")).toEqual([
      { event: "update", data: "first\nsecond" },
    ]);
  });

  it("does not split an event when a CRLF is divided across chunks", () => {
    const decoder = new SSEDecoder();
    expect(decoder.push('data: {"a":\r')).toEqual([]);
    expect(decoder.push("\ndata: 1}\r\n\r\n")).toEqual([
      { event: "message", data: '{"a":\n1}' },
    ]);
  });

  it("flushes a final event when the stream ends with a lone CR", () => {
    const decoder = new SSEDecoder();
    expect(decoder.push("data: hello\r")).toEqual([]);
    expect(decoder.finish()).toEqual([{ event: "message", data: "hello" }]);
    expect(decoder.finish()).toEqual([]);
  });

  it("handles CRLF and LF line endings within a chunk", () => {
    expect(decodeSSEText("data: first\r\ndata: second\r\n\r\n")).toEqual([
      { event: "message", data: "first\nsecond" },
    ]);
    expect(decodeSSEText("data: first\ndata: second\n\n")).toEqual([
      { event: "message", data: "first\nsecond" },
    ]);
  });
});
