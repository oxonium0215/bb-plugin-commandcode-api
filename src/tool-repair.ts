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
 * Insert an error placeholder for every assistant tool-call that has no result
 * in the retained history. A history with an unanswered call is rejected by the
 * gateway on every later turn, so the repair has to run before the next request
 * is built. Mutates `messages` in place; returns how many placeholders it added.
 */
export function repairDanglingToolCalls(messages: GatewayMessage[], reason?: string): number {
  const value = reason ?? "Interrupted before this call completed.";

  // A result stored anywhere in the history already answers its call, even when
  // it sits far from the assistant message that opened it. Inserting a second
  // one would answer the same id twice, so every id found is treated as closed.
  const answered = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    for (const part of message.content) answered.add(sanitizeToolCallId(part.toolCallId));
  }

  let inserted = 0;
  let index = 0;
  while (index < messages.length) {
    const message = messages[index]!;
    if (message.role !== "assistant") {
      index += 1;
      continue;
    }

    const calls: ToolCallRef[] = [];
    for (const part of message.content) {
      if (part.type !== "tool-call") continue;
      calls.push({ callId: sanitizeToolCallId(part.toolCallId), name: part.toolName });
    }
    if (calls.length === 0) {
      index += 1;
      continue;
    }

    // This message's own results are the consecutive `tool` rows right after it;
    // anything further down already counts through `answered`.
    const answeredHere = new Set<string>();
    let end = index + 1;
    while (end < messages.length) {
      const row = messages[end]!;
      if (row.role !== "tool") break;
      for (const part of row.content) answeredHere.add(sanitizeToolCallId(part.toolCallId));
      end += 1;
    }

    const open = calls.filter((call) => !answeredHere.has(call.callId) && !answered.has(call.callId));
    if (open.length === 0) {
      index = end;
      continue;
    }

    const placeholders = buildUnansweredToolResults(open, new Set(), value);
    for (const call of open) answered.add(call.callId);
    // Right after the assistant message and the results it already has, so the
    // gateway sees each call answered before the next assistant turn.
    messages.splice(end, 0, ...placeholders);
    inserted += placeholders.length;
    index = end + placeholders.length;
  }
  return inserted;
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
