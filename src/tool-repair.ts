import { sanitizeToolCallId, type GatewayMessage } from "./gateway.js";

export interface ToolCallRef {
  callId: string;
  name: string;
}

/**
 * Placeholder results for calls that never executed, so every tool-call keeps a
 * result. A history whose last assistant message still carries an unanswered
 * call is rejected by the gateway on the next turn (and would poison a checkpoint
 * fork), so the missing answers are recorded as errors rather than left absent.
 */
export function buildUnansweredToolResults(
  calls: readonly ToolCallRef[],
  answered: ReadonlySet<string>,
  reason?: string,
): GatewayMessage[] {
  const value = reason ?? "Interrupted before execution.";
  const results: GatewayMessage[] = [];
  for (const call of calls) {
    if (answered.has(call.callId)) continue;
    results.push({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: sanitizeToolCallId(call.callId),
          toolName: call.name,
          output: { type: "error-text", value },
        },
      ],
    });
  }
  return results;
}

/**
 * Append placeholders for the calls a turn left open. Only calls the history
 * actually records as unanswered get one: a stream that died before the
 * assistant message was persisted must not leave orphan results behind.
 * Mutates and returns the history.
 */
export function appendUnansweredToolResults(
  messages: GatewayMessage[],
  calls: readonly ToolCallRef[],
  answered: ReadonlySet<string>,
  reason?: string,
): GatewayMessage[] {
  const recorded = new Set<string>();
  const answeredInHistory = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "tool-call") recorded.add(part.toolCallId);
      }
    } else if (message.role === "tool") {
      for (const part of message.content) answeredInHistory.add(part.toolCallId);
    }
  }

  const openCalls = calls.filter((call) => {
    if (answered.has(call.callId)) return false;
    const id = sanitizeToolCallId(call.callId);
    return recorded.has(id) && !answeredInHistory.has(id);
  });
  const placeholders = buildUnansweredToolResults(openCalls, answered, reason);
  if (placeholders.length === 0) return messages;
  messages.push(...placeholders);
  return messages;
}

/**
 * Drop trailing messages that leave a tool-call unanswered: trailing `tool` rows
 * first, then the assistant message that carried the calls. A history ending in
 * an assistant text message or a user message is returned unchanged.
 */
export function trimTrailingDanglingToolCalls<T extends { role: string; content: unknown }>(
  messages: readonly T[],
): T[] {
  let end = messages.length;
  while (end > 0 && messages[end - 1]!.role === "tool") end -= 1;
  while (end > 0) {
    const last = messages[end - 1]!;
    if (last.role !== "assistant" || !Array.isArray(last.content)) break;
    const carriesCalls = last.content.some(
      (part) =>
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "tool-call",
    );
    if (!carriesCalls) break;
    end -= 1;
  }
  return messages.slice(0, end);
}
