import {
  THREAD_DELTA_NOTIFICATION_METHOD,
  type ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";

/**
 * BB resolves an item delta's turn scope from the turn it is currently
 * assembling. When that scope is missing — a thread whose BB-side assembly
 * state has drifted, which a restart clears — the delta is dropped silently:
 * no item, no error, and `bb thread output` comes back empty while the
 * provider session holds the answer.
 *
 * `noTurnFallback` is the protocol's escape hatch for exactly this: the
 * assembler turns the dropped item into a thread-scoped `provider/unhandled`
 * event carrying the raw payload, so the output is visible (and greppable in
 * `bb thread log`) instead of vanishing.
 *
 * Only whole-item deltas get the fallback. Text and output deltas are
 * deliberately left alone: they fire per token, so attaching the fallback
 * there would turn one broken thread into a firehose of unhandled events.
 */
export function withNoTurnFallback(
  threadId: string,
  deltas: readonly ThreadDelta[],
): ThreadDelta[] {
  return deltas.map((delta) => {
    if (delta.kind !== "item.open" && delta.kind !== "item.close") return delta;
    if (delta.noTurnFallback !== undefined) return delta;
    // The payload must not carry the fallback itself, or the event would quote
    // a copy of itself.
    const { noTurnFallback: _existing, ...bare } = delta;
    return {
      ...delta,
      noTurnFallback: {
        rawType: `thread-delta:${delta.kind}`,
        raw: {
          jsonrpc: "2.0",
          method: THREAD_DELTA_NOTIFICATION_METHOD,
          // The delta type allows payloads the bridge serialises as-is (tool
          // args are `unknown`), so the copy is made JSON-safe rather than
          // asserted: whatever reaches the event is what went on the wire.
          params: JSON.parse(JSON.stringify({ threadId, deltas: [bare] })),
        },
      },
    };
  });
}
