import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";

/**
 * BB records a thread's provider session from the `thread/identity` event.
 * Without it the first turn runs, but later sends (queued messages, follow-ups,
 * resume) fail with "Thread <id> has no provider session".
 */
export function buildThreadIdentityDeltas(providerThreadId: string): ThreadDelta[] {
  return [{ kind: "thread.started" }, { kind: "thread.identity", providerThreadId }];
}
