import { describe, expect, it } from "vitest";
import { mcpManager } from "../../src/mcp/manager.js";
import {
  buildToolDefinitions,
  executeToolCall,
  type ToolRunContext,
} from "../../src/tools.js";

/**
 * Opt-in end-to-end check against the host's real `~/.bb/mcp.json`, so the
 * tool surface can be exercised without going through a bb session.
 *
 *   MCP_E2E=1 npx vitest run test/manual
 *   MCP_E2E=1 MCP_E2E_SERVER=agy-fast MCP_E2E_TOOL=quick_outline npx vitest run test/manual
 */
const enabled = process.env.MCP_E2E === "1";
const serverName = process.env.MCP_E2E_SERVER ?? "agy-fast";
const toolName = process.env.MCP_E2E_TOOL ?? "quick_outline";

function makeContext(): ToolRunContext {
  return {
    cwd: process.cwd(),
    permissionMode: "full",
    threadId: "thread_e2e",
    providerThreadId: "ccapi_e2e",
    disallowedTools: new Set<string>(),
    dynamicTools: [],
    toolCallTracker: {} as ToolRunContext["toolCallTracker"],
    signal: new AbortController().signal,
  };
}

describe.skipIf(!enabled)("MCP tools against the host hub file", () => {
  it("exposes mcp_list and mcp_call when a server is configured", () => {
    const names = buildToolDefinitions([], new Set()).map((tool) => tool.name);
    expect(names).toContain("mcp_list");
    expect(names).toContain("mcp_call");
  });

  it("keeps the MCP tools out when the thread disallows them", () => {
    const names = buildToolDefinitions([], new Set(["mcp_list", "mcp_call"])).map((tool) => tool.name);
    expect(names).not.toContain("mcp_list");
    expect(names).not.toContain("mcp_call");
  });

  it(`lists the tools on ${serverName}`, async () => {
    const outcome = await executeToolCall("mcp_list", { server: serverName }, makeContext());
    expect(outcome.isError).toBe(false);
    expect(outcome.readOnly).toBe(true);
    expect(outcome.output).toContain(toolName);
    console.log(`--- mcp_list ${serverName} ---\n${outcome.output.slice(0, 800)}`);
  });

  it(`calls ${toolName} on ${serverName}`, async () => {
    const outcome = await executeToolCall(
      "mcp_call",
      {
        server: serverName,
        tool: toolName,
        arguments: { paths: ["src/tools.ts"] },
      },
      makeContext(),
    );
    console.log(
      `--- mcp_call ${serverName}.${toolName}: isError=${outcome.isError} chars=${outcome.output.length} ---`,
    );
    console.log(outcome.output.slice(0, 600));
    expect(outcome.output.length).toBeGreaterThan(20);
    expect(outcome.isError).toBe(false);
  });

  it("reports an unknown server without throwing", async () => {
    const outcome = await executeToolCall("mcp_call", { server: "nope", tool: "x" }, makeContext());
    expect(outcome.isError).toBe(true);
    expect(outcome.output).toMatch(/Unknown MCP server "nope"|not usable/);
  });

  it("releases the MCP child processes", () => {
    mcpManager.dispose();
    expect(mcpManager.hasServers()).toBe(true);
  });
});
