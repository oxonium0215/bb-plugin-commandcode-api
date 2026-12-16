import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runAgentTurn, type LiveThreadSession } from "../src/agent.js";
import { AccountStateStore } from "../src/account-state.js";
import { ThreadSessionStore } from "../src/session-store.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "ccapi-turn-"));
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
          { id: "a1", label: "Only", apiKey: "key_only", enabled: true },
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

function writeTextStep(res: ServerResponse, text: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(JSON.stringify({ type: "text-start" }) + "\n");
  res.write(JSON.stringify({ type: "text-delta", text }) + "\n");
  res.write(JSON.stringify({ type: "text-end" }) + "\n");
  res.write(JSON.stringify({ type: "finish", finishReason: "stop" }) + "\n");
  res.end();
}

function listen(server: ReturnType<typeof createServer>): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

describe("steer during a turn", () => {
  it("answers a steer that lands while the last step is streaming", async () => {
    const dir = makeTempDir();
    const bodies: string[] = [];
    let session: LiveThreadSession | undefined;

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
      let raw = "";
      req.on("data", (c: Buffer) => {
        raw += c.toString("utf8");
      });
      req.on("end", () => {
        bodies.push(raw);
        if (bodies.length === 1) {
          // Behave like BB: the steer arrives while step 1 is still streaming.
          session?.queuedSteers.push([
            { type: "text", text: "also rename the module", mentions: [] },
          ]);
          writeTextStep(res, "first step done");
          return;
        }
        writeTextStep(res, "steer handled");
      });
    });
    const baseURL = await listen(server);

    try {
      session = makeSession(dir, baseURL, "thr_steer");
      const deltas: Array<{ kind?: string; status?: string }> = [];
      await runAgentTurn({
        session,
        input: [{ type: "text", text: "start the task", mentions: [] }],
        options: session.options,
        store: new ThreadSessionStore(dir),
        toolCallTracker: {
          forwardToolCall: async () => ({ content: "", isError: false }),
          handleToolCallResponse: () => false,
          resolvePendingToolCalls: () => {},
        },
        emit: (_tid, d) =>
          deltas.push(...(d as Array<{ kind?: string; status?: string }>)),
        accountStore: new AccountStateStore(join(dir, "account-state.json")),
      });

      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toContain("also rename the module");
      const boundaries = deltas.filter((d) => d.kind === "turn.boundary");
      expect(boundaries).toHaveLength(1);
      expect(boundaries[0]?.status).toBe("completed");
      expect(session.queuedSteers).toHaveLength(0);
    } finally {
      server.close();
    }
  });

  it("ends the turn when no steer is waiting", async () => {
    const dir = makeTempDir();
    const bodies: string[] = [];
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
      req.resume();
      req.on("end", () => {
        bodies.push("seen");
        writeTextStep(res, "done");
      });
    });
    const baseURL = await listen(server);

    try {
      const session = makeSession(dir, baseURL, "thr_no_steer");
      await runAgentTurn({
        session,
        input: [{ type: "text", text: "hello", mentions: [] }],
        options: session.options,
        store: new ThreadSessionStore(dir),
        toolCallTracker: {
          forwardToolCall: async () => ({ content: "", isError: false }),
          handleToolCallResponse: () => false,
          resolvePendingToolCalls: () => {},
        },
        emit: () => {},
        accountStore: new AccountStateStore(join(dir, "account-state.json")),
      });
      expect(bodies).toHaveLength(1);
    } finally {
      server.close();
    }
  });
});

describe("abort while a tool is running", () => {
  it("ends the turn instead of waiting for a tool that never returns", async () => {
    const dir = makeTempDir();
    let session: LiveThreadSession | undefined;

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
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          JSON.stringify({
            type: "tool-call",
            toolCallId: "call_slow",
            toolName: "slow",
            input: { note: "never returns" },
          }) + "\n",
        );
        res.write(
          JSON.stringify({ type: "finish", finishReason: "tool-calls" }) + "\n",
        );
        res.end();
      });
    });
    const baseURL = await listen(server);

    try {
      session = makeSession(dir, baseURL, "thr_abort_tool");
      session.dynamicTools = [
        {
          name: "slow",
          description: "Never returns",
          inputSchema: { type: "object" },
        },
      ];
      const deltas: Array<Record<string, unknown>> = [];
      const t0 = Date.now();
      await runAgentTurn({
        session,
        input: [{ type: "text", text: "run the slow tool", mentions: [] }],
        options: session.options,
        store: new ThreadSessionStore(dir),
        toolCallTracker: {
          // A tool that ignores the abort is exactly the case that used to pin
          // the turn: the loop waited for it no matter what Stop did.
          forwardToolCall: () =>
            new Promise<{ content: string; isError: boolean }>((resolve) => {
              const timer = setTimeout(
                () => resolve({ content: "too late", isError: false }),
                5000,
              );
              timer.unref?.();
            }),
          handleToolCallResponse: () => false,
          resolvePendingToolCalls: () => {},
        },
        emit: (_tid, d) => {
          for (const delta of d as Array<{
            kind?: string;
            key?: { providerItemId?: string };
          }>) {
            deltas.push(delta);
            // Stop arrives as soon as the call is announced and before it returns.
            if (
              delta.kind === "item.open" &&
              delta.key?.providerItemId === "tool_call_slow"
            ) {
              session?.activeAbort?.abort();
            }
          }
        },
        accountStore: new AccountStateStore(join(dir, "account-state.json")),
      });

      expect(Date.now() - t0).toBeLessThan(3000);
      const boundaries = deltas.filter((d) => d.kind === "turn.boundary");
      expect(boundaries).toHaveLength(1);
      expect(boundaries[0]?.status).toBe("interrupted");

      // The abandoned call is answered, so the history is not dangling.
      expect(session.messages.at(-1)).toMatchObject({
        role: "tool",
        content: [{ toolCallId: "call_slow", output: { type: "error-text" } }],
      });
      const result = session.messages.at(-1) as {
        content: Array<{ output: { value: string } }>;
      };
      expect(result.content[0]?.output.value).toContain("[Interrupted]");

      // And its late completion must not close an item on the finished turn.
      expect(deltas.filter((d) => d.kind === "item.close")).toEqual([]);
    } finally {
      server.close();
    }
  }, 20_000);
});

describe("a tool that throws", () => {
  it("costs one call, not the whole turn", async () => {
    const dir = makeTempDir();
    let calls = 0;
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
      req.resume();
      req.on("end", () => {
        calls += 1;
        if (calls === 1) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            JSON.stringify({
              type: "tool-call",
              toolCallId: "call_boom",
              toolName: "boom",
              input: { note: "explode" },
            }) + "\n",
          );
          res.write(
            JSON.stringify({ type: "finish", finishReason: "tool-calls" }) +
              "\n",
          );
          res.end();
          return;
        }
        writeTextStep(res, "recovered");
      });
    });
    const baseURL = await listen(server);

    try {
      const session = makeSession(dir, baseURL, "thr_boom");
      session.dynamicTools = [
        {
          name: "boom",
          description: "Always explodes",
          inputSchema: { type: "object" },
        },
      ];
      const deltas: Array<Record<string, unknown>> = [];
      await runAgentTurn({
        session,
        input: [{ type: "text", text: "use boom", mentions: [] }],
        options: session.options,
        store: new ThreadSessionStore(dir),
        toolCallTracker: {
          forwardToolCall: async () => {
            throw new Error("boom exploded");
          },
          handleToolCallResponse: () => false,
          resolvePendingToolCalls: () => {},
        },
        emit: (_tid, d) =>
          deltas.push(...(d as Array<Record<string, unknown>>)),
        accountStore: new AccountStateStore(join(dir, "account-state.json")),
      });

      expect(calls).toBe(2);
      const closes = deltas.filter((d) => d.kind === "item.close");
      const failed = closes.find((d) => d.status === "failed");
      expect(failed).toBeDefined();
      expect(String(failed?.resultText)).toContain("boom exploded");
      const boundaries = deltas.filter((d) => d.kind === "turn.boundary");
      expect(boundaries).toHaveLength(1);
      expect(boundaries[0]?.status).toBe("completed");
    } finally {
      server.close();
    }
  });
});
