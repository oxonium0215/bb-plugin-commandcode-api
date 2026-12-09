import { describe, expect, it } from "vitest";
import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { withNoTurnFallback } from "../src/deltas.js";

const threadId = "thr_delta_fallback";

function itemOpen(): ThreadDelta {
  return {
    kind: "item.open",
    key: { providerItemId: "item_1" },
    item: { type: "agentMessage" },
  } as unknown as ThreadDelta;
}

function itemClose(): ThreadDelta {
  return {
    kind: "item.close",
    key: { providerItemId: "item_1" },
    item: { type: "agentMessage" },
    status: "completed",
  } as unknown as ThreadDelta;
}

describe("withNoTurnFallback", () => {
  it("gives whole-item deltas a fallback that quotes the delta without itself", () => {
    const [opened] = withNoTurnFallback(threadId, [itemOpen()]) as Array<
      ThreadDelta & { noTurnFallback?: { rawType: string; raw: Record<string, unknown> } }
    >;

    expect(opened?.noTurnFallback?.rawType).toBe("thread-delta:item.open");
    const raw = opened?.noTurnFallback?.raw as {
      method?: string;
      params?: { threadId?: string; deltas?: Array<Record<string, unknown>> };
    };
    expect(raw.method).toBe("thread/delta");
    expect(raw.params?.threadId).toBe(threadId);
    expect(raw.params?.deltas).toHaveLength(1);
    // Quoting the delta with its own fallback inside would nest a copy of the
    // event per retry.
    expect(raw.params?.deltas?.[0]).not.toHaveProperty("noTurnFallback");
    expect(raw.params?.deltas?.[0]).toMatchObject({ kind: "item.open" });
  });

  it("covers item.close as well, since a close is what carries the final text", () => {
    const [closed] = withNoTurnFallback(threadId, [itemClose()]) as Array<
      ThreadDelta & { noTurnFallback?: { rawType: string } }
    >;
    expect(closed?.noTurnFallback?.rawType).toBe("thread-delta:item.close");
  });

  it("leaves per-token deltas alone: one fallback per token would flood the thread", () => {
    const textDelta = {
      kind: "item.textDelta",
      key: { providerItemId: "item_1" },
      delta: "hello",
    } as unknown as ThreadDelta;
    expect(withNoTurnFallback(threadId, [textDelta])[0]).toEqual(textDelta);
  });

  it("keeps turn deltas untouched, and never adds a providerTurnId", () => {
    const deltas = [
      { kind: "turn.open" },
      { kind: "turn.mainRun", state: "running" },
      { kind: "input.accepted", clientRequestId: "creq_1" },
      { kind: "turn.boundary", status: "completed", claimIfIdle: true },
    ] as unknown as ThreadDelta[];

    const out = withNoTurnFallback(threadId, deltas);
    expect(out).toEqual(deltas);
    expect(out.filter((delta) => "providerTurnId" in delta)).toEqual([]);
  });

  it("respects a fallback the caller already supplied", () => {
    const withOwn = {
      ...(itemClose() as object),
      noTurnFallback: { rawType: "raw/own", raw: { jsonrpc: "2.0", method: "raw/own" } },
    } as unknown as ThreadDelta;

    expect(withNoTurnFallback(threadId, [withOwn])[0]).toEqual(withOwn);
  });
});
