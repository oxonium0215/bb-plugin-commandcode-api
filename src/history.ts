import type { GatewayMessage, GatewayContentBlock } from "./gateway.js";

/** Base64 characters of retained image data one conversation may carry. */
export const DEFAULT_MAX_HISTORY_IMAGE_BYTES = 2 * 1024 * 1024;
/** Serialized characters of conversation history kept before the oldest turns are dropped. */
export const DEFAULT_MAX_HISTORY_CHARS = 600_000;
/** Overrides the history budget, mostly so summarization can be exercised on purpose. */
export const HISTORY_MAX_CHARS_ENV = "BB_CCAPI_HISTORY_MAX_CHARS";

/**
 * The history budget: the constant, or whatever the environment asks for when it
 * names a positive number of characters with a sane lower bound.
 */
export function resolveMaxHistoryChars(
  env: NodeJS.ProcessEnv = process.env,
  fallback = DEFAULT_MAX_HISTORY_CHARS,
): number {
  const raw = env[HISTORY_MAX_CHARS_ENV];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1_000) return fallback;
  return Math.floor(parsed);
}

const OMITTED_IMAGE_TEXT =
  "[image omitted: the conversation exceeded its inline image budget; re-attach it if it is still needed]";

/**
 * When a budget is exceeded, compact down to this fraction of it rather than to
 * the boundary. Every compaction rewrites an early message, which invalidates
 * the provider's prefix cache from that point on; compacting to the boundary
 * would let one new image or message re-trigger it on the very next turn.
 */
const LOW_WATERMARK = 0.75;

export interface HistoryCompactionOptions {
  maxChars?: number;
  maxImageBytes?: number;
}

/**
 * Replace the oldest retained images with a text placeholder until the
 * conversation fits `maxImageBytes`. The gateway stream is stateless, so every
 * retained image is re-sent on every turn; offloading is what keeps a long
 * screenshot-heavy thread from growing without bound.
 */
function offloadImages(messages: GatewayMessage[], maxImageBytes: number): GatewayMessage[] {
  const images: Array<{ messageIndex: number; partIndex: number; chars: number }> = [];
  let total = 0;
  messages.forEach((message, messageIndex) => {
    if (!Array.isArray(message.content)) return;
    message.content.forEach((part, partIndex) => {
      if (typeof part !== "object" || part === null || part.type !== "image") return;
      const chars = typeof part.image === "string" ? part.image.length : 0;
      total += chars;
      images.push({ messageIndex, partIndex, chars });
    });
  });
  if (total <= maxImageBytes) return messages;

  const next = [...messages];
  const target = maxImageBytes * LOW_WATERMARK;
  for (const entry of images) {
    if (total <= target) break;
    const source = next[entry.messageIndex]!;
    const content = [...(source.content as GatewayContentBlock[])];
    content[entry.partIndex] = { type: "text", text: OMITTED_IMAGE_TEXT };
    next[entry.messageIndex] = { ...source, content } as GatewayMessage;
    total -= entry.chars;
  }
  return next;
}

/**
 * Drop the oldest complete turns until the history fits `maxChars`. Trimming
 * only at user-message boundaries keeps every assistant tool-call attached to
 * its tool-result.
 */
function dropOldestTurns(messages: GatewayMessage[], maxChars: number): GatewayMessage[] {
  const sizes = messages.map((message) => JSON.stringify(message).length);
  let total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= maxChars) return messages;

  const target = maxChars * LOW_WATERMARK;
  let cut = 0;
  for (let index = 1; index < messages.length && total > target; index += 1) {
    if (messages[index]!.role !== "user") continue;
    for (let drop = cut; drop < index; drop += 1) total -= sizes[drop]!;
    cut = index;
  }
  return cut === 0 ? messages : messages.slice(cut);
}

/**
 * Bound the history a turn sends: images are offloaded oldest-first, then the
 * oldest complete turns are dropped. Returns the same array when nothing had to
 * change, so the caller can skip a save.
 */
export function compactHistory(
  messages: GatewayMessage[],
  options: HistoryCompactionOptions = {},
): GatewayMessage[] {
  const offloaded = offloadImages(
    messages,
    options.maxImageBytes ?? DEFAULT_MAX_HISTORY_IMAGE_BYTES,
  );
  return dropOldestTurns(offloaded, options.maxChars ?? resolveMaxHistoryChars());
}
