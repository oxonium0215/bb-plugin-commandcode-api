import { describe, expect, it, vi } from "vitest";
import type { GatewayMessage } from "../src/gateway.js";
import { compactHistory } from "../src/history.js";
import {
  compactWithSummary,
  planSummarySplit,
  SUMMARY_MARKER,
  withSummary,
} from "../src/summarize.js";

function text(size: number): string {
  return "x".repeat(size);
}

/** Alternating user/assistant turns, each roughly `size` characters. */
function turns(count: number, size: number): GatewayMessage[] {
  const messages: GatewayMessage[] = [];
  for (let index = 0; index < count; index += 1) {
    messages.push(
      index % 2 === 0
        ? { role: "user", content: `${index}: ${text(size)}` }
        : { role: "assistant", content: [{ type: "text", text: `${index}: ${text(size)}` }] },
    );
  }
  return messages;
}

describe("planSummarySplit", () => {
  it("cuts at a user boundary and keeps the newest turns", () => {
    const messages = turns(12, 100);
    const split = planSummarySplit(messages, 300);
    expect(split).not.toBeNull();
    expect(split!.head.length).toBeGreaterThanOrEqual(6);
    expect(split!.tail[0]!.role).toBe("user");
    expect(split!.tail.at(-1)).toEqual(messages.at(-1));
    expect(split!.head.length + split!.tail.length).toBe(messages.length);
  });

  it("refuses when everything fits in the retained tail", () => {
    expect(planSummarySplit(turns(12, 10), 100_000)).toBeNull();
  });

  it("refuses a head too small to be worth a round trip", () => {
    const messages = turns(6, 100);
    expect(planSummarySplit(messages, 200)).toBeNull();
  });

  it("never splits between a tool call and its result", () => {
    const messages: GatewayMessage[] = [];
    for (let index = 0; index < 4; index += 1) {
      messages.push({ role: "user", content: `ask ${index} ${text(80)}` });
      messages.push({
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: `c${index}`, toolName: "bash", input: { cmd: "ls" } }],
      });
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `c${index}`,
            toolName: "bash",
            output: { type: "text", value: text(80) },
          },
        ],
      });
    }
    // One turn here is ~430 chars, so keep two whole turns (~860).
    const split = planSummarySplit(messages, 900);
    expect(split).not.toBeNull();
    expect(split!.tail[0]!.role).toBe("user");
    // Every retained assistant tool call is answered by the tool message after it.
    const tail = split!.tail;
    for (let index = 0; index < tail.length; index += 1) {
      const message = tail[index]!;
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      const part = message.content.find(
        (block): block is Extract<GatewayMessage, { role: "assistant" }>["content"][number] =>
          typeof block === "object" && block.type === "tool-call",
      );
      if (!part || part.type !== "tool-call") continue;
      const next = tail[index + 1];
      expect(next?.role).toBe("tool");
      const result = Array.isArray(next?.content) ? next.content[0] : undefined;
      const resultId = result && typeof result === "object" && result.type === "tool-result" ? result.toolCallId : "";
      expect(resultId).toBe(part.toolCallId);
    }
  });
});

describe("withSummary", () => {
  it("puts the summary first, marked and clipped", () => {
    const tail: GatewayMessage[] = [{ role: "user", content: "latest" }];
    const result = withSummary(tail, text(50), 20);
    expect(result).toHaveLength(2);
    expect(result[0]!.role).toBe("user");
    expect(String(result[0]!.content)).toContain(SUMMARY_MARKER);
    expect(String(result[0]!.content).endsWith("…")).toBe(true);
    expect(result[1]).toEqual(tail[0]);
  });
});

describe("compactWithSummary", () => {
  it("does nothing, and spends nothing, while the history fits", async () => {
    const complete = vi.fn(async () => "unused");
    const messages = turns(4, 10);
    const result = await compactWithSummary(messages, complete, { maxChars: 100_000 });
    expect(result).toBe(messages);
    expect(complete).not.toHaveBeenCalled();
  });

  it("replaces the oldest turns with a summary instead of dropping them", async () => {
    const complete = vi.fn(async () => "The user asked for X. Files a.ts and b.ts were changed.");
    const messages = turns(20, 200);
    const result = await compactWithSummary(messages, complete, {
      maxChars: 1_500,
      maxSummaryChars: 500,
    });

    expect(complete).toHaveBeenCalledTimes(1);
    expect(result.length).toBeLessThan(messages.length);
    expect(result[0]!.role).toBe("user");
    expect(String(result[0]!.content)).toContain(SUMMARY_MARKER);
    expect(String(result[0]!.content)).toContain("Files a.ts and b.ts were changed.");
    // The newest message survives untouched, so the model still sees what it asked last.
    expect(result.at(-1)).toEqual(messages.at(-1));
    expect(JSON.stringify(result).length).toBeLessThan(JSON.stringify(messages).length);
  });

  it("falls back to the mechanical trim when the model call fails", async () => {
    const complete = vi.fn(async () => {
      throw new Error("gateway down");
    });
    const messages = turns(20, 200);
    const result = await compactWithSummary(messages, complete, { maxChars: 1_500 });
    expect(result).toEqual(compactHistory(messages, { maxChars: 1_500 }));
    expect(JSON.stringify(result)).not.toContain(SUMMARY_MARKER);
  });

  it("falls back when the model returns nothing", async () => {
    const complete = vi.fn(async () => "   ");
    const messages = turns(20, 200);
    const result = await compactWithSummary(messages, complete, { maxChars: 1_500 });
    expect(JSON.stringify(result)).not.toContain(SUMMARY_MARKER);
    expect(result).toEqual(compactHistory(messages, { maxChars: 1_500 }));
  });
});
