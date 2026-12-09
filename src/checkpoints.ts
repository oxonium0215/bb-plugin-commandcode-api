/**
 * Provider checkpoints: a rewrite point BB can fork from.
 *
 * BB asks for a fork by naming the checkpoint id carried on a previous turn's
 * boundary delta. This provider stores its history as a plain message array per
 * thread, so a checkpoint is just "that thread, truncated after N messages" —
 * no snapshot needs to be stored, and an id stays valid for as long as the
 * history still holds that many messages.
 */
export const CHECKPOINT_PREFIX = "ccapi";

export interface ParsedCheckpoint {
  providerThreadId: string;
  messageCount: number;
}

/**
 * Provider thread ids are `ccapi_<uuid>` and never contain a colon, which is
 * what lets the id be split back apart on the colon.
 */
export function buildProviderCheckpointId(providerThreadId: string, messageCount: number): string {
  return `${CHECKPOINT_PREFIX}:${providerThreadId}:${messageCount}`;
}

/** Null for anything that is not a well-formed id from this provider. */
export function parseProviderCheckpointId(id: string): ParsedCheckpoint | null {
  const parts = id.split(":");
  if (parts.length !== 3) return null;
  const [prefix, providerThreadId, rawCount] = parts as [string, string, string];
  if (prefix !== CHECKPOINT_PREFIX) return null;
  if (providerThreadId.length === 0) return null;
  // Digits only: rejects "-1", "1.5", " 2" and "2x" before any coercion.
  if (!/^\d+$/.test(rawCount)) return null;
  const messageCount = Number(rawCount);
  if (!Number.isSafeInteger(messageCount)) return null;
  return { providerThreadId, messageCount };
}

/**
 * The history a checkpoint fork starts from. A checkpoint past the end of the
 * current history means the history was cut (compact, discard) after the turn
 * that handed the id out, so it is rejected rather than silently clamped.
 */
export function resolveCheckpointSlice<T>(args: {
  sourceProviderThreadId: string;
  messages: readonly T[];
  checkpointId: string;
}): { ok: true; messages: T[] } | { ok: false; reason: "malformed" | "other-thread" | "out-of-range" } {
  const parsed = parseProviderCheckpointId(args.checkpointId);
  if (!parsed) return { ok: false, reason: "malformed" };
  if (parsed.providerThreadId !== args.sourceProviderThreadId) {
    return { ok: false, reason: "other-thread" };
  }
  if (parsed.messageCount > args.messages.length) {
    return { ok: false, reason: "out-of-range" };
  }
  return { ok: true, messages: args.messages.slice(0, parsed.messageCount) };
}
