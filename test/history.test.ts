import { afterEach, describe, expect, it } from "vitest";
import type { GatewayMessage } from "../src/gateway.js";
import {
  DEFAULT_MAX_HISTORY_CHARS,
  HISTORY_MAX_CHARS_ENV,
  compactHistory,
  resolveMaxHistoryChars,
} from "../src/history.js";

const original = process.env[HISTORY_MAX_CHARS_ENV];

afterEach(() => {
  if (original === undefined) delete process.env[HISTORY_MAX_CHARS_ENV];
  else process.env[HISTORY_MAX_CHARS_ENV] = original;
});

function turns(count: number, size: number): GatewayMessage[] {
  const messages: GatewayMessage[] = [];
  for (let index = 0; index < count; index += 1) {
    messages.push(
      index % 2 === 0
        ? { role: "user", content: `${index}: ${"x".repeat(size)}` }
        : { role: "assistant", content: [{ type: "text", text: `${index}: ${"x".repeat(size)}` }] },
    );
  }
  return messages;
}

describe("resolveMaxHistoryChars", () => {
  it("falls back to the constant when unset or empty", () => {
    expect(resolveMaxHistoryChars({})).toBe(DEFAULT_MAX_HISTORY_CHARS);
    expect(resolveMaxHistoryChars({ [HISTORY_MAX_CHARS_ENV]: "  " })).toBe(DEFAULT_MAX_HISTORY_CHARS);
  });

  it("takes a positive character count", () => {
    expect(resolveMaxHistoryChars({ [HISTORY_MAX_CHARS_ENV]: "12000" })).toBe(12_000);
    expect(resolveMaxHistoryChars({ [HISTORY_MAX_CHARS_ENV]: "12000.7" })).toBe(12_000);
  });

  it("ignores values that would break compaction", () => {
    for (const bad of ["abc", "0", "-5", "999", "Infinity"]) {
      expect(resolveMaxHistoryChars({ [HISTORY_MAX_CHARS_ENV]: bad })).toBe(DEFAULT_MAX_HISTORY_CHARS);
    }
  });
});

describe("compactHistory with an environment budget", () => {
  it("honours the override when the caller passes no explicit budget", () => {
    const messages = turns(20, 200);
    expect(compactHistory(messages)).toBe(messages);

    process.env[HISTORY_MAX_CHARS_ENV] = "1500";
    const trimmed = compactHistory(messages);
    expect(trimmed.length).toBeLessThan(messages.length);
    expect(JSON.stringify(trimmed).length).toBeLessThanOrEqual(1500);
  });

  it("lets an explicit budget win over the environment", () => {
    process.env[HISTORY_MAX_CHARS_ENV] = "1500";
    const messages = turns(20, 200);
    expect(compactHistory(messages, { maxChars: 10_000_000 })).toBe(messages);
  });
});
