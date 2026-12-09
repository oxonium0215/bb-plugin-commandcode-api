import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runAgentTurn, type LiveThreadSession } from "../src/agent.js";
import { AccountStateStore } from "../src/account-state.js";
import type { GatewayMessage } from "../src/gateway.js";
import { ThreadSessionStore } from "../src/session-store.js";

function toolCallIds(messages: readonly GatewayMessage[]): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant"
      ? message.content.filter((part) => part.type === "tool-call").map((part) => part.toolCallId)
      : [],
  );
}

function toolResultIds(messages: readonly GatewayMessage[]): string[] {
  return messages.flatMap((message) =>
    message.role === "tool" ? message.content.map((part) => part.toolCallId) : [],
  );
}

describe("runAgentTurn aborted while a tool batch is running", () => {
  it("answers the calls that never ran so the stored history is not dangling", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccapi-turn-repair-"));
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url?.startsWith("/provider/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.url !== "/alpha/generate") {
        res.writeHead(404);
        res.end();
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`${JSON.stringify({ type: "text-start" })}\n`);
        res.write(`${JSON.stringify({ type: "text-delta", text: "writing your files" })}\n`);
        res.write(`${JSON.stringify({ type: "text-end" })}\n`);
        res.write(
          `${JSON.stringify({
            type: "tool-call",
            toolCallId: "call_first",
            toolName: "write_file",
            input: { path: "first.txt", content: "first" },
          })}\n`,
        );
        res.write(
          `${JSON.stringify({
            type: "tool-call",
            toolCallId: "call_second",
            toolName: "write_file",
            input: { path: "second.txt", content: "second" },
          })}\n`,
        );
        res.write(`${JSON.stringify({ type: "finish", finishReason: "tool-calls" })}\n`);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const session: LiveThreadSession = {
      threadId: "thr_turn_repair",
      providerThreadId: "ccapi_turn_repair",
      cwd: dir,
      options: {
        model: "deepseek/deepseek-v4.1-flash",
        reasoningLevel: "low",
        permissionMode: "auto",
        approvalReviewer: "automatic",
        permissionEscalation: "deny",
        permissionScope: "workspace",
        envVars: {
          COMMANDCODE_ACCOUNTS: JSON.stringify([{ id: "a1", label: "First", apiKey: "key_first", enabled: true }]),
        },
        providerOptions: { baseURL: `http://127.0.0.1:${port}`, http1: true, includeLocalAuth: false },
      },
      dynamicTools: [],
      disallowedTools: new Set(),
      messages: [],
      totalUsage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: 0,
      },
      activeAbort: null,
      running: false,
      queuedSteers: [],
      discarded: false,
    };

    const boundary: string[] = [];
    try {
      await runAgentTurn({
        session,
        input: [{ type: "text", text: "write two files", mentions: [] }],
        options: session.options,
        store: new ThreadSessionStore(dir),
        toolCallTracker: {
          forwardToolCall: async () => ({ content: "", isError: false }),
          handleToolCallResponse: () => false,
          resolvePendingToolCalls: () => {},
        },
        emit: (_threadId, deltas) => {
          for (const delta of deltas as Array<{
            kind?: string;
            key?: { providerItemId?: string };
            status?: string;
          }>) {
            if (delta.kind === "turn.boundary" && delta.status) boundary.push(delta.status);
            // Abort as soon as the agent announces the first write: the second
            // call is then never started, which is the dangling-call case.
            if (delta.kind === "item.open" && delta.key?.providerItemId === "tool_call_first") {
              session.activeAbort?.abort();
            }
          }
        },
        accountStore: new AccountStateStore(join(dir, "account-state.json")),
      });

      expect(boundary).toEqual(["interrupted"]);
      expect(toolCallIds(session.messages)).toEqual(["call_first", "call_second"]);
      expect(toolResultIds(session.messages)).toEqual(["call_first", "call_second"]);
      expect(session.messages[session.messages.length - 1]).toMatchObject({
        role: "tool",
        content: [{ toolCallId: "call_second", output: { type: "error-text" } }],
      });
      expect(readFileSync(join(dir, "first.txt"), "utf8")).toBe("first");
      expect(existsSync(join(dir, "second.txt"))).toBe(false);

      // The repair is persisted with the rest of the history, so a fork sees it.
      const stored = new ThreadSessionStore(dir).load("ccapi_turn_repair");
      expect(stored?.messages).toEqual(session.messages);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
