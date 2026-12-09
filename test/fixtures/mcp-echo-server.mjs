// Minimal stdio MCP server used by test/mcp.test.ts to exercise the client
// handshake, tool listing, tool calls, client-side requests and progress.
let buffer = "";
let lastRootsResponse = null;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    index = buffer.indexOf("\n");
    if (line === "") continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    // Responses from the client to our own requests carry an id and no method.
    if (message.method === undefined) {
      if (message.id === 900) lastRootsResponse = message;
      continue;
    }
    if (message.id === undefined || message.id === null) continue;
    switch (message.method) {
      case "initialize":
        reply(message.id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "echo-test", version: "1.0.0" },
          instructions: "Echo tools used by the commandcode-api tests.",
        });
        // Ask the client for its workspace roots, the way real servers do.
        send({ jsonrpc: "2.0", id: 900, method: "roots/list", params: {} });
        break;
      case "tools/list": {
        const many = Number(process.env.MANY_TOOLS ?? "0");
        if (many > 0) {
          reply(message.id, {
            tools: Array.from({ length: many }, (_, index) => ({
              name: `tool-${index}`,
              description: `Fixture tool number ${index} with a description long enough to be truncated by the list formatter.`,
              inputSchema: { type: "object", properties: { text: { type: "string" } } },
            })),
          });
          break;
        }
        reply(message.id, {
          tools: [
            {
              name: "echo",
              description: "Echo the text argument back.",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              },
            },
            {
              name: "client_state",
              description: "Report what the client answered when asked for its roots.",
              inputSchema: { type: "object", properties: {} },
              annotations: { readOnlyHint: true },
            },
            {
              name: "slow_progress",
              description: "Streams progress notifications before answering.",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        });
        break;
      }
      case "tools/call": {
        const args = message.params?.arguments ?? {};
        const name = message.params?.name;
        if (name === "client_state") {
          reply(message.id, {
            content: [{ type: "text", text: JSON.stringify(lastRootsResponse) }],
          });
          break;
        }
        if (name === "slow_progress") {
          const steps = Number(args.steps ?? 4);
          const intervalMs = Number(args.intervalMs ?? 300);
          const token = message.params?._meta?.progressToken;
          let step = 0;
          const tick = () => {
            step += 1;
            if (token) {
              send({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: { progressToken: token, progress: step, total: steps },
              });
            }
            if (step >= steps) {
              reply(message.id, { content: [{ type: "text", text: `done:${steps}` }] });
              return;
            }
            setTimeout(tick, intervalMs);
          };
          setTimeout(tick, intervalMs);
          break;
        }
        if (name !== "echo") {
          send({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32602, message: `unknown tool ${name}` },
          });
          break;
        }
        if (args.fail === true) {
          reply(message.id, { content: [{ type: "text", text: "boom" }], isError: true });
          break;
        }
        reply(message.id, { content: [{ type: "text", text: `echo:${args.text ?? ""}` }] });
        break;
      }
      default:
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
    }
  }
});
