import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { McpStdioClient } from "../src/mcp/client.js";
import { McpManager, mcpManager } from "../src/mcp/manager.js";
import { loadMcpServers } from "../src/mcp/servers.js";
import { executeToolCall, type ToolRunContext } from "../src/tools.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-echo-server.mjs", import.meta.url));

const tempRoots: string[] = [];

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "ccapi-mcp-"));
  tempRoots.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
}

function makeHome(files: { host?: unknown; local?: unknown }): string {
  const home = makeRoot();
  mkdirSync(join(home, ".bb"), { recursive: true });
  if (files.host !== undefined) writeJson(join(home, ".bb", "mcp.json"), files.host);
  if (files.local !== undefined) writeJson(join(home, ".bb", "mcp.local.json"), files.local);
  return home;
}

function makeProject(files: { host?: unknown; local?: unknown }): string {
  const project = makeRoot();
  mkdirSync(join(project, ".bb"), { recursive: true });
  if (files.host !== undefined) writeJson(join(project, ".bb", "mcp.json"), files.host);
  if (files.local !== undefined) writeJson(join(project, ".bb", "mcp.local.json"), files.local);
  return project;
}

afterAll(() => {
  for (const dir of tempRoots) {
    try {
      // A just-killed MCP child can still hold its cwd on Windows for a moment.
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best effort: the OS cleans the temp directory */
    }
  }
});

describe("loadMcpServers", () => {
  it("reads stdio entries, skips disabled and http ones, and reports sources", () => {
    const home = makeHome({
      host: {
        servers: {
          alpha: { command: "node", args: ["alpha.mjs", "--verbose"] },
          disabledOne: { command: "node", args: ["x.mjs"], enabled: false },
          remoteOne: { url: "https://example.invalid/mcp" },
          broken: { args: ["no-command.mjs"] },
        },
      },
    });

    const result = loadMcpServers({ homeDir: home, env: {} });

    expect(result.servers).toEqual([
      { name: "alpha", command: "node", args: ["alpha.mjs", "--verbose"], env: {} },
    ]);
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { name: "disabledOne", reason: "disabled" },
        { name: "remoteOne", reason: "http transport not supported" },
        { name: "broken", reason: "missing command" },
      ]),
    );
    expect(result.sources).toEqual([join(home, ".bb", "mcp.json")]);
  });

  it("lets a project entry override a host entry and adds project-only servers", () => {
    const home = makeHome({
      host: {
        servers: {
          shared: { command: "host-cmd", args: ["host"] },
          hostOnly: { command: "node", args: ["host-only.mjs"] },
        },
      },
    });
    const project = makeProject({
      host: {
        servers: {
          shared: { command: "project-cmd", args: ["project"] },
          projectOnly: { command: "node", args: ["project-only.mjs"] },
        },
      },
    });

    const result = loadMcpServers({ homeDir: home, projectDir: project, env: {} });
    const byName = new Map(result.servers.map((server) => [server.name, server]));

    expect(byName.get("shared")?.command).toBe("project-cmd");
    expect(byName.get("shared")?.args).toEqual(["project"]);
    expect(byName.get("hostOnly")?.command).toBe("node");
    expect(byName.get("projectOnly")?.command).toBe("node");
    expect(result.sources).toHaveLength(2);
  });

  it("expands ${VAR} from mcp.local.json first and then the host environment", () => {
    const home = makeHome({
      host: {
        servers: {
          withValues: {
            command: "node",
            args: ["--token", "${FROM_LOCAL}", "--host", "${FROM_ENV}"],
            env: { API_KEY: "${FROM_LOCAL}" },
          },
        },
      },
      local: { FROM_LOCAL: "local-value" },
    });

    const result = loadMcpServers({ homeDir: home, env: { FROM_ENV: "env-value" } });

    expect(result.servers).toEqual([
      {
        name: "withValues",
        command: "node",
        args: ["--token", "local-value", "--host", "env-value"],
        env: { API_KEY: "local-value" },
      },
    ]);
  });

  it("skips a server whose variables cannot be resolved and names them", () => {
    const home = makeHome({
      host: {
        servers: {
          needsSecret: { command: "node", args: ["${MISSING_ONE}", "${MISSING_TWO}"] },
        },
      },
    });

    const result = loadMcpServers({ homeDir: home, env: {} });

    expect(result.servers).toEqual([]);
    expect(result.skipped).toEqual([
      { name: "needsSecret", reason: "unresolved MISSING_ONE,MISSING_TWO" },
    ]);
  });

  it("returns nothing when no hub files exist", () => {
    const home = makeRoot();
    const result = loadMcpServers({ homeDir: home, env: {} });
    expect(result).toEqual({ servers: [], skipped: [], sources: [] });
  });
});

describe("McpStdioClient", () => {
  it("handshakes, lists tools and calls one", async () => {
    const client = new McpStdioClient({ command: process.execPath, args: [FIXTURE] });
    try {
      await client.start();
      const tools = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["echo", "client_state", "slow_progress"]);

      const ok = await client.callTool("echo", { text: "hi" });
      expect(ok).toEqual({ text: "echo:hi", isError: false });

      const failed = await client.callTool("echo", { fail: true });
      expect(failed.isError).toBe(true);
      expect(failed.text).toBe("boom");
    } finally {
      client.close();
    }
  });

  it("surfaces a JSON-RPC error from the server", async () => {
    const client = new McpStdioClient({ command: process.execPath, args: [FIXTURE] });
    try {
      await client.start();
      await expect(client.callTool("missing", {})).rejects.toThrow(/unknown tool missing/);
    } finally {
      client.close();
    }
  });

  it("fails with a clear message when the command does not exist", async () => {
    const client = new McpStdioClient({ command: "definitely-not-a-command-xyz", args: [] });
    await expect(client.start()).rejects.toThrow(/could not start MCP server|MCP server error/);
    client.close();
  });
});

describe("McpManager", () => {  it("starts a configured project server, calls it, and reports unknown names", async () => {
    const home = makeHome({});
    const project = makeProject({
      host: {
        servers: {
          echoTest: { command: process.execPath, args: [FIXTURE] },
        },
      },
    });
    const manager = new McpManager();
    try {
      // Project servers are layered on top of the real host file, so assert on
      // this project's own entry rather than the complete list.
      expect(manager.serverNames(project)).toContain("echoTest");

      const listed = await manager.listTools("echoTest", project);
      expect(listed.error).toBeUndefined();
      expect(listed.tools.map((tool) => tool.name)).toEqual(["echo", "client_state", "slow_progress"]);

      const called = await manager.callTool("echoTest", "echo", { text: "yo" }, project);
      expect(called).toEqual({ text: "echo:yo", isError: false });

      const unknown = await manager.callTool("noSuchServer", "echo", {}, project);
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toMatch(/Unknown MCP server "noSuchServer"/);
    } finally {
      manager.dispose();
      await new Promise((resolve) => setTimeout(resolve, 150));
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* best effort */
      }
    }
  });
});

function makeContext(cwd: string): ToolRunContext {
  return {
    cwd,
    permissionMode: "full",
    threadId: "thread_test",
    providerThreadId: "ccapi_test",
    disallowedTools: new Set<string>(),
    dynamicTools: [],
    toolCallTracker: {} as ToolRunContext["toolCallTracker"],
    signal: new AbortController().signal,
  };
}

describe("mcp_list output", () => {
  it("shows the server version and the description it reports", async () => {
    const project = makeProject({
      host: { servers: { echoTest: { command: process.execPath, args: [FIXTURE] } } },
    });
    try {
      const outcome = await executeToolCall("mcp_list", { server: "echoTest" }, makeContext(project));
      expect(outcome.isError).toBe(false);
      expect(outcome.readOnly).toBe(true);
      expect(outcome.output).toContain("echoTest v1.0.0 (3 tools)");
      expect(outcome.output).toContain("Echo tools used by the commandcode-api tests.");
      expect(outcome.output).toContain("- echo: Echo the text argument back.");
      expect(outcome.output).toContain("input: {");
    } finally {
      mcpManager.dispose();
    }
  });

  it("marks annotated tools read-only in the listing and the call outcome", async () => {
    const project = makeProject({
      host: { servers: { echoTest: { command: process.execPath, args: [FIXTURE] } } },
    });
    try {
      const listed = await executeToolCall("mcp_list", { server: "echoTest" }, makeContext(project));
      expect(listed.output).toContain("- client_state [read-only]:");
      expect(listed.output).toContain("- echo: Echo the text argument back.");

      const called = await executeToolCall(
        "mcp_call",
        { server: "echoTest", tool: "client_state", arguments: {} },
        makeContext(project),
      );
      expect(called.isError).toBe(false);
      expect(called.readOnly).toBe(true);

      const echo = await executeToolCall(
        "mcp_call",
        { server: "echoTest", tool: "echo", arguments: { text: "hi" } },
        makeContext(project),
      );
      expect(echo.output).toContain("echo:hi");
      // No annotation means unknown, so it must not be reported as read-only.
      expect(echo.readOnly).toBe(false);
    } finally {
      mcpManager.dispose();
    }
  });
  it("prefers a hub-file description over the server's own prose", async () => {
    const project = makeProject({
      host: {
        servers: {
          echoTest: {
            command: process.execPath,
            args: [FIXTURE],
            description: "From the hub file.",
          },
        },
      },
    });
    try {
      const outcome = await executeToolCall("mcp_list", { server: "echoTest" }, makeContext(project));
      expect(outcome.output).toContain("— From the hub file.");
      expect(outcome.output).not.toContain("Echo tools used by the commandcode-api tests.");
    } finally {
      mcpManager.dispose();
    }
  });

  it("drops per-tool schemas and caps the list for large catalogues", async () => {
    process.env.MANY_TOOLS = "80";
    const project = makeProject({
      host: { servers: { echoTest: { command: process.execPath, args: [FIXTURE] } } },
    });
    try {
      const outcome = await executeToolCall("mcp_list", { server: "echoTest" }, makeContext(project));
      expect(outcome.output).toContain("(80 tools)");
      expect(outcome.output).toContain("- tool-0:");
      expect(outcome.output).not.toContain("input: {");
      expect(outcome.output).toContain("- (+20 more tools)");
    } finally {
      delete process.env.MANY_TOOLS;
      mcpManager.dispose();
    }
  });
});
describe("client-side requests and progress", () => {
  it("answers the server's roots/list with the workspace root", async () => {
    const client = new McpStdioClient({
      command: process.execPath,
      args: [FIXTURE],
      roots: [process.cwd()],
      requestTimeoutMs: 10_000,
    });
    try {
      await client.start();
      await client.listTools();
      const state = await client.callTool("client_state", {});
      expect(state.text).toContain("file:///");
      expect(state.text).toContain("roots");
    } finally {
      client.close();
    }
  });

  it("keeps a slow call alive while the server reports progress", async () => {
    const client = new McpStdioClient({
      command: process.execPath,
      args: [FIXTURE],
      requestTimeoutMs: 1_000,
    });
    try {
      await client.start();
      // Four ticks at 300 ms outlast the 1 s timeout; progress must extend it.
      const result = await client.callTool("slow_progress", { steps: 5, intervalMs: 300 });
      expect(result.text).toContain("done:5");
    } finally {
      client.close();
    }
  }, 20_000);

  it("surfaces read-only annotations and leaves unannotated tools unknown", async () => {
    const client = new McpStdioClient({ command: process.execPath, args: [FIXTURE] });
    try {
      await client.start();
      const tools = await client.listTools();
      expect(tools.find((tool) => tool.name === "client_state")?.readOnly).toBe(true);
      expect(tools.find((tool) => tool.name === "echo")?.readOnly).toBeUndefined();
      expect(client.toolDescriptor("client_state")?.readOnly).toBe(true);
    } finally {
      client.close();
    }
  });
});