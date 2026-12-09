import { describe, expect, it } from "vitest";
import type { GatewayMessage } from "../src/gateway.js";
import {
  appendUnansweredToolResults,
  buildUnansweredToolResults,
  trimTrailingDanglingToolCalls,
} from "../src/tool-repair.js";

const CALLS = [
  { callId: "call_1", name: "read_file" },
  { callId: "call_2", name: "bash" },
];

function toolCall(callId: string, name: string): GatewayMessage {
  return {
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: callId, toolName: name, input: {} }],
  };
}

function toolResult(callId: string, name: string): GatewayMessage {
  return {
    role: "tool",
    content: [
      { type: "tool-result", toolCallId: callId, toolName: name, output: { type: "text", value: "ok" } },
    ],
  };
}

describe("buildUnansweredToolResults", () => {
  it("answers only the calls that never ran", () => {
    const results = buildUnansweredToolResults(CALLS, new Set(["call_1"]));

    expect(results).toEqual([
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_2",
            toolName: "bash",
            output: { type: "error-text", value: "Interrupted before execution." },
          },
        ],
      },
    ]);
  });

  it("returns nothing when every call was answered", () => {
    expect(buildUnansweredToolResults(CALLS, new Set(["call_1", "call_2"]))).toEqual([]);
  });

  it("uses the supplied reason", () => {
    const results = buildUnansweredToolResults(CALLS, new Set(), "The turn failed before this call ran.");

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      content: [{ output: { type: "error-text", value: "The turn failed before this call ran." } }],
    });
    expect(results[1]).toMatchObject({
      content: [{ output: { type: "error-text", value: "The turn failed before this call ran." } }],
    });
  });

  it("sanitizes ids so the result matches the call block", () => {
    const long = "x".repeat(80);
    const results = buildUnansweredToolResults(
      [
        { callId: "call_1|abc", name: "read_file" },
        { callId: long, name: "bash" },
      ],
      new Set(),
    );

    expect(results[0]).toMatchObject({ content: [{ toolCallId: "call_1" }] });
    expect(results[1]).toMatchObject({ content: [{ toolCallId: "x".repeat(64) }] });
  });
});

describe("appendUnansweredToolResults", () => {
  it("closes the open calls on the last assistant message", () => {
    const history: GatewayMessage[] = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call_1", toolName: "read_file", input: {} },
          { type: "tool-call", toolCallId: "call_2", toolName: "bash", input: {} },
        ],
      },
    ];

    const repaired = appendUnansweredToolResults(history, CALLS, new Set(["call_1"]));

    expect(repaired).toBe(history);
    expect(history[2]).toEqual({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_2",
          toolName: "bash",
          output: { type: "error-text", value: "Interrupted before execution." },
        },
      ],
    });
  });

  it("leaves history alone when the calls were persisted after an answer", () => {
    const history: GatewayMessage[] = [
      toolCall("call_1", "read_file"),
      toolResult("call_1", "read_file"),
    ];

    expect(appendUnansweredToolResults(history, CALLS, new Set(["call_1"]))).toBe(history);
    expect(history).toHaveLength(2);
  });

  it("does not invent results for a call the history never recorded", () => {
    // The gateway stream died before the assistant message was persisted; the
    // calls parsed from it must not leave orphan tool rows behind.
    const history: GatewayMessage[] = [{ role: "user", content: "hi" }];

    expect(appendUnansweredToolResults(history, CALLS, new Set())).toBe(history);
    expect(history).toHaveLength(1);
  });

  it("leaves an empty history alone", () => {
    const history: GatewayMessage[] = [];

    expect(appendUnansweredToolResults(history, CALLS, new Set())).toEqual([]);
  });
});

describe("trimTrailingDanglingToolCalls", () => {
  it("drops a trailing assistant message that carries unanswered calls", () => {
    const user: GatewayMessage = { role: "user", content: "hi" };
    const history = [user, toolCall("call_1", "read_file")];

    expect(trimTrailingDanglingToolCalls(history)).toEqual([user]);
  });

  it("drops the dangling call left after an answered exchange", () => {
    const first = toolCall("call_1", "read_file");
    const history = [first, toolResult("call_1", "read_file"), toolCall("call_2", "bash")];

    expect(trimTrailingDanglingToolCalls(history)).toEqual([first, toolResult("call_1", "read_file")]);
  });

  it("drops trailing tool rows too", () => {
    const history = [toolCall("call_1", "read_file"), toolResult("call_1", "read_file")];

    expect(trimTrailingDanglingToolCalls(history)).toEqual([]);
  });

  it("leaves a clean history unchanged", () => {
    const history: GatewayMessage[] = [
      { role: "user", content: "hi" },
      toolCall("call_1", "read_file"),
      toolResult("call_1", "read_file"),
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];

    expect(trimTrailingDanglingToolCalls(history)).toEqual(history);
  });

  it("leaves a history that ends with a user message unchanged", () => {
    const history: GatewayMessage[] = [
      toolCall("call_1", "read_file"),
      toolResult("call_1", "read_file"),
      { role: "user", content: "next" },
    ];

    expect(trimTrailingDanglingToolCalls(history)).toEqual(history);
  });

  it("handles an empty history", () => {
    expect(trimTrailingDanglingToolCalls([])).toEqual([]);
  });
});
