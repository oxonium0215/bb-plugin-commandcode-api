import { describe, expect, it } from "vitest";
import type { GatewayMessage } from "../src/gateway.js";
import { trimTrailingDanglingToolCalls } from "../src/tool-repair.js";
import {
  CHECKPOINT_PREFIX,
  buildProviderCheckpointId,
  parseProviderCheckpointId,
  resolveCheckpointSlice,
} from "../src/checkpoints.js";

const THREAD = "ccapi_0123456789abcdef";

describe("buildProviderCheckpointId / parseProviderCheckpointId", () => {
  it("round trips a thread id and a message count", () => {
    const id = buildProviderCheckpointId(THREAD, 6);

    expect(id).toBe(`${CHECKPOINT_PREFIX}:${THREAD}:6`);
    expect(parseProviderCheckpointId(id)).toEqual({ providerThreadId: THREAD, messageCount: 6 });
  });

  it("keeps a zero message count", () => {
    expect(parseProviderCheckpointId(buildProviderCheckpointId(THREAD, 0))).toEqual({
      providerThreadId: THREAD,
      messageCount: 0,
    });
  });

  it("rejects anything that is not this provider's checkpoint id", () => {
    for (const id of ["", "ccapi:", "ccapi:t", "ccapi:t:abc", "ccapi:t:-1", "other:t:3"]) {
      expect(parseProviderCheckpointId(id), id).toBeNull();
    }
  });
});

describe("resolveCheckpointSlice", () => {
  const messages = ["m0", "m1", "m2", "m3", "m4"];

  it("slices the history at the checkpoint", () => {
    const result = resolveCheckpointSlice({
      sourceProviderThreadId: THREAD,
      messages,
      checkpointId: buildProviderCheckpointId(THREAD, 2),
    });

    expect(result).toEqual({ ok: true, messages: ["m0", "m1"] });
  });

  it("refuses a checkpoint that belongs to another thread", () => {
    const result = resolveCheckpointSlice({
      sourceProviderThreadId: THREAD,
      messages,
      checkpointId: buildProviderCheckpointId("ccapi_other", 2),
    });

    expect(result).toEqual({ ok: false, reason: "other-thread" });
  });

  it("refuses a checkpoint past the end of the history", () => {
    const result = resolveCheckpointSlice({
      sourceProviderThreadId: THREAD,
      messages,
      checkpointId: buildProviderCheckpointId(THREAD, 6),
    });

    expect(result).toEqual({ ok: false, reason: "out-of-range" });
  });

  it("refuses a malformed checkpoint id", () => {
    const result = resolveCheckpointSlice({
      sourceProviderThreadId: THREAD,
      messages,
      checkpointId: "not-a-checkpoint",
    });

    expect(result).toEqual({ ok: false, reason: "malformed" });
  });

  it("yields a forkable history when the checkpoint lands on a dangling tool-call", () => {
    // A store written before the turn repaired its open calls still holds the
    // assistant message with no results; the fork path trims it away.
    const history: GatewayMessage[] = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call_1", toolName: "read_file", input: {} }],
      },
    ];
    const result = resolveCheckpointSlice({
      sourceProviderThreadId: THREAD,
      messages: history,
      checkpointId: buildProviderCheckpointId(THREAD, 2),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(trimTrailingDanglingToolCalls(result.messages)).toEqual([history[0]]);
  });
});
