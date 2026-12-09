import {
  compactHistory,
  resolveMaxHistoryChars,
  type HistoryCompactionOptions,
} from "./history.js";
import type { GatewayMessage } from "./gateway.js";

/** Marks the message that stands in for the turns a summary replaced. */
export const SUMMARY_MARKER = "[earlier conversation — summary]";
/** Serialized characters allowed for the summary itself. */
export const DEFAULT_SUMMARY_MAX_CHARS = 4_000;
/** Fraction of the budget the retained (unsummarized) tail may occupy. */
const TAIL_FRACTION = 0.5;
/** Refuse to summarize a head this small: the round trip costs more than it saves. */
const MIN_HEAD_MESSAGES = 6;

export interface CompletionRequest {
  system: string;
  messages: GatewayMessage[];
  maxTokens: number;
}

/**
 * One plain completion. Injected so the summarizer stays testable and so the
 * agent, which owns the account pool, decides which key pays for it.
 */
export type CompleteText = (request: CompletionRequest) => Promise<string>;

const SUMMARY_SYSTEM = [
  "You compress an agent conversation so it can continue with less context.",
  "Return only the summary: no preamble, no markdown headings.",
  "Keep, in this order of priority:",
  "1. what the user asked for and any constraints or preferences they stated",
  "2. what was already done (files created or changed, commands run, results)",
  "3. decisions made and why, including approaches that were rejected",
  "4. what is still open, and the next step",
  "Drop pleasantries, restated code, and tool output that no longer matters.",
  "Refer to files by path. Write in the language the user used.",
].join("\n");

function serializedSize(message: GatewayMessage): number {
  try {
    return JSON.stringify(message).length;
  } catch {
    return 0;
  }
}

/**
 * Split history into the part to summarize and the part to keep verbatim.
 * The cut lands on a user message so no assistant tool call is separated from
 * the tool result that answers it.
 */
export function planSummarySplit(
  messages: readonly GatewayMessage[],
  keepChars: number,
): { head: GatewayMessage[]; tail: GatewayMessage[] } | null {
  let kept = 0;
  let cut = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    kept += serializedSize(messages[index]!);
    if (kept > keepChars) break;
    // Keep walking after the first boundary that fits: the earliest one is the
    // largest tail whose turns are still whole.
    if (messages[index]!.role === "user") cut = index;
  }
  if (cut <= 0) return null;
  const head = messages.slice(0, cut);
  const tail = messages.slice(cut);
  if (head.length < MIN_HEAD_MESSAGES || tail.length === 0) return null;
  return { head, tail };
}

/** Flatten the head into one transcript the summarizer can read. */
function transcriptOf(messages: readonly GatewayMessage[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    const content = message.content;
    if (typeof content === "string") {
      lines.push(`user: ${content}`);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type === "text") lines.push(`${message.role}: ${part.text}`);
      else if (part.type === "image") lines.push(`${message.role}: [image]`);
      else if (part.type === "tool-call") {
        lines.push(`assistant → ${part.toolName} ${JSON.stringify(part.input)}`);
      } else if (part.type === "tool-result") {
        lines.push(`tool ${part.toolName}: ${part.output.value.slice(0, 400)}`);
      }
    }
  }
  return lines.join("\n");
}

export function buildSummaryRequest(head: readonly GatewayMessage[], maxTokens: number): CompletionRequest {
  return {
    system: SUMMARY_SYSTEM,
    messages: [
      {
        role: "user",
        content: [
          "Summarize the conversation below so the agent can keep working from it.",
          "",
          transcriptOf(head),
        ].join("\n"),
      },
    ],
    maxTokens,
  };
}

export function withSummary(
  tail: readonly GatewayMessage[],
  summary: string,
  maxChars: number,
): GatewayMessage[] {
  const clipped = summary.length > maxChars ? `${summary.slice(0, maxChars)}…` : summary;
  return [{ role: "user", content: `${SUMMARY_MARKER}\n${clipped}` }, ...tail];
}

export interface CompactOptions extends HistoryCompactionOptions {
  maxSummaryChars?: number;
}

/**
 * Bound the history a turn sends. Below the budget nothing happens and no model
 * call is made; above it the oldest turns are replaced by a model-written
 * summary, which keeps what they established instead of dropping it. If the
 * summary cannot be produced, the previous mechanical trim still applies.
 */
export async function compactWithSummary(
  messages: GatewayMessage[],
  complete: CompleteText,
  options: CompactOptions = {},
): Promise<GatewayMessage[]> {
  const maxChars = options.maxChars ?? resolveMaxHistoryChars();
  const mechanical = compactHistory(messages, options);
  if (mechanical === messages) return messages;

  const split = planSummarySplit(messages, maxChars * TAIL_FRACTION);
  if (!split) return mechanical;

  let summary: string;
  try {
    summary = (await complete(buildSummaryRequest(split.head, 2_000))).trim();
  } catch {
    return mechanical;
  }
  if (summary === "") return mechanical;

  const combined = withSummary(
    split.tail,
    summary,
    options.maxSummaryChars ?? DEFAULT_SUMMARY_MAX_CHARS,
  );
  // Images in the retained tail still need offloading.
  return compactHistory(combined, options);
}
