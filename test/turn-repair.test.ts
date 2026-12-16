import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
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
      ? message.content
          .filter((part) => part.type === "tool-call")
          .map((part) => part.toolCallId)
      : [],
  );
}

function toolResultIds(messages: readonly GatewayMessage[]): string[] {
  return messages.flatMap((message) =>
    message.role === "tool"
      ? message.content.map((part) => part.toolCallId)
      : [],
  );
}

/** Stands in for the gateway: model discovery plus whatever the test streams. */
async function startStubGateway(
  reply: (res: ServerResponse) => void,
  onRequest?: (body: string) => void,
): Promise<{ baseURL: string; close: () => void }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url?.startsWith("/provider/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    if (req.url !== "/v1/generate") {
      res.writeHead(404);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      onRequest?.(body);
      reply(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { baseURL: `http://127.0.0.1:${port}`, close: () => server.close() };
}

function makeSession(
  dir: string,
  baseURL: string,
  threadId: string,
): LiveThreadSession {
  return {
    threadId,
    providerThreadId: `ccapi_${threadId}`,
    cwd: dir,
    options: {
      model: "deepseek/deepseek-v4.1-flash",
      reasoningLevel: "low",
      permissionMode: "auto",
      approvalReviewer: "automatic",
      permissionEscalation: "deny",
      permissionScope: "workspace",
      envVars: {
        COMMANDCODE_ACCOUNTS: JSON.stringify([
          { id: "a1", label: "First", apiKey: "key_first", enabled: true },
        ]),
      },
      providerOptions: { baseURL, http1: true },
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
}

const toolCallTracker = {
  forwardToolCall: async () => ({ content: "", isError: false }),
  handleToolCallResponse: () => false,
  resolvePendingToolCalls: () => {},
};

describe("runAgentTurn aborted while a tool batch is running", () => {
  it("answers the calls that never ran so the stored history is not dangling", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccapi-turn-repair-"));
    const gateway = await startStubGateway((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`${JSON.stringify({ type: "text-start" })}\n`);
      res.write(
        `${JSON.stringify({ type: "text-delta", text: "writing your files" })}\n`,
      );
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
      res.write(
        `${JSON.stringify({ type: "finish", finishReason: "tool-calls" })}\n`,
      );
      res.end();
    });
    const session = makeSession(dir, gateway.baseURL, "thr_turn_repair");

    const boundary: string[] = [];
    try {
      await runAgentTurn({
        session,
        input: [{ type: "text", text: "write two files", mentions: [] }],
        options: session.options,
        store: new ThreadSessionStore(dir),
        toolCallTracker,
        emit: (_threadId, deltas) => {
          for (const delta of deltas as Array<{
            kind?: string;
            key?: { providerItemId?: string };
            status?: string;
          }>) {
            if (delta.kind === "turn.boundary" && delta.status)
              boundary.push(delta.status);
            // Abort as soon as the agent announces the first write: the second
            // call is then never started, which is the dangling-call case.
            if (
              delta.kind === "item.open" &&
              delta.key?.providerItemId === "tool_call_first"
            ) {
              session.activeAbort?.abort();
            }
          }
        },
        accountStore: new AccountStateStore(join(dir, "account-state.json")),
      });

      expect(boundary).toEqual(["interrupted"]);
      expect(toolCallIds(session.messages)).toEqual([
        "call_first",
        "call_second",
      ]);
      expect(toolResultIds(session.messages)).toEqual([
        "call_first",
        "call_second",
      ]);
      expect(session.messages[session.messages.length - 1]).toMatchObject({
        role: "tool",
        content: [
          { toolCallId: "call_second", output: { type: "error-text" } },
        ],
      });
      expect(readFileSync(join(dir, "first.txt"), "utf8")).toBe("first");
      expect(existsSync(join(dir, "second.txt"))).toBe(false);

      // The repair is persisted with the rest of the history, so a fork sees it.
      const stored = new ThreadSessionStore(dir).load(session.providerThreadId);
      expect(stored?.messages).toEqual(session.messages);
    } finally {
      gateway.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("runAgentTurn on a history with an unanswered tool call", () => {
  it("answers it before the first request so the gateway accepts the turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccapi-turn-stale-"));
    const bodies: string[] = [];
    const gateway = await startStubGateway(
      (res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`${JSON.stringify({ type: "text-start" })}\n`);
        res.write(
          `${JSON.stringify({ type: "text-delta", text: "carrying on" })}\n`,
        );
        res.write(`${JSON.stringify({ type: "text-end" })}\n`);
        res.write(
          `${JSON.stringify({ type: "finish", finishReason: "stop" })}\n`,
        );
        res.end();
      },
      (body) => bodies.push(body),
    );
    const session = makeSession(dir, gateway.baseURL, "thr_turn_stale");
    // What a turn killed mid-call leaves behind: a call block with no result.
    session.messages.push(
      { role: "user", content: "start the server" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call_stale",
            toolName: "bash",
            input: { command: "npm run dev" },
          },
        ],
      },
    );

    try {
      await runAgentTurn({
        session,
        input: [{ type: "text", text: "what happened?", mentions: [] }],
        options: session.options,
        store: new ThreadSessionStore(dir),
        toolCallTracker,
        emit: () => {},
        accountStore: new AccountStateStore(join(dir, "account-state.json")),
      });

      // The repair has to be on the wire, not just on disk: the gateway rejects
      // the whole request when a call has no result.
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain("call_stale");
      expect(bodies[0]).toContain("Interrupted before this call completed.");

      expect(session.messages[2]).toMatchObject({
        role: "tool",
        content: [{ toolCallId: "call_stale", output: { type: "error-text" } }],
      });
      expect(toolResultIds(session.messages)).toEqual(["call_stale"]);

      const stored = new ThreadSessionStore(dir).load(session.providerThreadId);
      expect(stored?.messages).toEqual(session.messages);
    } finally {
      gateway.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("turn deltas", () => {
  it("never carries providerTurnId, and keeps the checkpoint id on the boundary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccapi-turn-deltas-"));
    const gateway = await startStubGateway((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`${JSON.stringify({ type: "text-start" })}\n`);
      res.write(
        `${JSON.stringify({ type: "text-delta", text: "nothing to do" })}\n`,
      );
      res.write(`${JSON.stringify({ type: "text-end" })}\n`);
      res.write(
        `${JSON.stringify({ type: "finish", finishReason: "stop" })}\n`,
      );
      res.end();
    });
    const session = makeSession(dir, gateway.baseURL, "thr_turn_deltas");
    // A BB-started turn: the id exists, but it must stay off the wire. A
    // turn.open that carries it makes BB's delta translator return early, so
    // currentTurnId is never assigned, the turn's items are dropped and
    // turn/input/accepted is never emitted.
    session.activeTurnClientRequestId = "turn_client_9f3";

    const deltas: Array<Record<string, unknown>> = [];
    try {
      await runAgentTurn({
        session,
        input: [{ type: "text", text: "hello", mentions: [] }],
        options: session.options,
        store: new ThreadSessionStore(dir),
        toolCallTracker,
        emit: (_threadId, emitted) => {
          deltas.push(...(emitted as Array<Record<string, unknown>>));
        },
        accountStore: new AccountStateStore(join(dir, "account-state.json")),
      });

      expect(deltas.length).toBeGreaterThan(0);
      const tagged = deltas.filter((delta) => "providerTurnId" in delta);
      expect(
        tagged,
        "a turn delta carries providerTurnId: BB then skips assigning currentTurnId, drops the turn's items and never emits turn/input/accepted",
      ).toEqual([]);
      expect(deltas.filter((delta) => delta.kind === "turn.open")).toEqual([
        { kind: "turn.open" },
      ]);

      const boundary = deltas.find((delta) => delta.kind === "turn.boundary");
      expect(boundary).toMatchObject({ status: "completed" });
      expect(boundary?.providerCheckpointId).toBeTypeOf("string");
      expect(boundary?.providerCheckpointId as string).toMatch(
        /^ccapi:.*:\d+$/,
      );
    } finally {
      gateway.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
