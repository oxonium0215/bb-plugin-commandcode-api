import { describe, expect, it } from "vitest";
import type { GatewayMessage } from "../src/gateway.js";
import {
  appendUnansweredToolResults,
  buildUnansweredToolResults,
  repairDanglingToolCalls,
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

describe("repairDanglingToolCalls", () => {
  it("answers a call the history left open, right after it", () => {
    const history: GatewayMessage[] = [{ role: "user", content: "hi" }, toolCall("call_1", "bash")];

    expect(repairDanglingToolCalls(history)).toBe(1);
    expect(history).toHaveLength(3);
    expect(history[2]).toEqual({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_1",
          toolName: "bash",
          output: { type: "error-text", value: "Interrupted before this call completed." },
        },
      ],
    });
  });

  it("fills only the unanswered calls and keeps them after the answers that exist", () => {
    const history: GatewayMessage[] = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call_1", toolName: "read_file", input: {} },
          { type: "tool-call", toolCallId: "call_2", toolName: "bash", input: {} },
        ],
      },
      toolResult("call_1", "read_file"),
      { role: "user", content: "next" },
    ];

    expect(repairDanglingToolCalls(history)).toBe(1);
    expect(history).toHaveLength(5);
    expect(history[2]).toMatchObject({ role: "tool", content: [{ toolCallId: "call_1" }] });
    expect(history[3]).toMatchObject({
      role: "tool",
      content: [{ toolCallId: "call_2", output: { type: "error-text" } }],
    });
    expect(history[4]).toEqual({ role: "user", content: "next" });
  });

  it("leaves a clean history untouched", () => {
    const history: GatewayMessage[] = [
      { role: "user", content: "hi" },
      toolCall("call_1", "read_file"),
      toolResult("call_1", "read_file"),
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const before = history.length;

    expect(repairDanglingToolCalls(history)).toBe(0);
    expect(history).toHaveLength(before);
  });

  it("leaves an empty history alone", () => {
    const history: GatewayMessage[] = [];

    expect(repairDanglingToolCalls(history)).toBe(0);
    expect(history).toEqual([]);
  });

  it("does not answer a call that already has a result further down", () => {
    const history: GatewayMessage[] = [
      toolCall("call_1", "read_file"),
      { role: "assistant", content: [{ type: "text", text: "meanwhile" }] },
      toolResult("call_1", "read_file"),
    ];

    expect(repairDanglingToolCalls(history)).toBe(0);
    expect(history).toHaveLength(3);
  });

  it("matches a result stored under the sanitized id", () => {
    const history: GatewayMessage[] = [toolCall("call_1|abc", "read_file"), toolResult("call_1", "read_file")];

    expect(repairDanglingToolCalls(history)).toBe(0);
    expect(history).toHaveLength(2);
  });

  it("answers the open calls of several assistant messages", () => {
    const history: GatewayMessage[] = [
      { role: "user", content: "go" },
      toolCall("call_1", "read_file"),
      { role: "assistant", content: [{ type: "text", text: "reading on" }] },
      toolCall("call_2", "bash"),
    ];

    expect(repairDanglingToolCalls(history)).toBe(2);
    expect(history).toHaveLength(6);
    expect(history[2]).toMatchObject({ role: "tool", content: [{ toolCallId: "call_1" }] });
    expect(history[5]).toMatchObject({ role: "tool", content: [{ toolCallId: "call_2" }] });
  });

  it("uses the supplied reason", () => {
    const history: GatewayMessage[] = [toolCall("call_1", "bash")];

    expect(repairDanglingToolCalls(history, "The provider was killed mid-call.")).toBe(1);
    expect(history[1]).toMatchObject({
      content: [{ output: { type: "error-text", value: "The provider was killed mid-call." } }],
    });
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
