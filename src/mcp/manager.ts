import { McpStdioClient, type McpServerInfo, type McpToolDescriptor } from "./client.js";
import { loadMcpServers, type McpServerLoadResult, type McpStdioServerSpec } from "./servers.js";

/** Re-read the hub files at most this often, so an edit lands without a restart. */
const CONFIG_TTL_MS = 5_000;
/** A server that is idle this long is stopped; the next call restarts it. */
const IDLE_TTL_MS = 120_000;

interface Entry {
  client: McpStdioClient;
  spec: McpStdioServerSpec;
  lastUsedAt: number;
  idleTimer: NodeJS.Timeout | null;
}

export interface McpToolsResult {
  tools: McpToolDescriptor[];
  error?: string;
  serverInfo?: McpServerInfo | null;
}

function keyOf(server: string, projectDir: string): string {
  return `${projectDir}\u0000${server}`;
}

/**
 * Owns the MCP child processes for this provider session. Servers start on
 * first use, stay warm while the agent keeps calling them, and are reaped after
 * an idle interval so an MCP-heavy turn does not leave orphan processes behind.
 */
export class McpManager {
  private readonly entries = new Map<string, Entry>();
  private readonly configCache = new Map<string, { at: number; result: McpServerLoadResult }>();

  load(projectDir?: string): McpServerLoadResult {
    const key = projectDir ?? "";
    const cached = this.configCache.get(key);
    const now = Date.now();
    if (cached && now - cached.at < CONFIG_TTL_MS) return cached.result;
    const result = loadMcpServers({ projectDir });
    this.configCache.set(key, { at: now, result });
    return result;
  }

  hasServers(projectDir?: string): boolean {
    return this.load(projectDir).servers.length > 0;
  }

  serverNames(projectDir?: string): string[] {
    return this.load(projectDir).servers.map((server) => server.name);
  }

  async listTools(serverName: string, projectDir?: string): Promise<McpToolsResult> {    let entry: Entry;
    try {
      entry = await this.entry(serverName, projectDir);
    } catch (error) {
      return { tools: [], error: (error as Error).message };
    }
    try {
      const tools = await entry.client.listTools();
      this.touch(keyOf(serverName, projectDir ?? ""), entry);
      return { tools, serverInfo: entry.client.serverInfo };
    } catch (error) {
      this.drop(keyOf(serverName, projectDir ?? ""));
      return { tools: [], error: (error as Error).message };
    }
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: unknown,
    projectDir?: string,
  ): Promise<{ text: string; isError: boolean }> {
    try {
      const entry = await this.entry(serverName, projectDir);
      const result = await entry.client.callTool(toolName, args);
      this.touch(keyOf(serverName, projectDir ?? ""), entry);
      return result;
    } catch (error) {
      this.drop(keyOf(serverName, projectDir ?? ""));
      return { text: (error as Error).message, isError: true };
    }
  }

  dispose(): void {
    for (const key of [...this.entries.keys()]) this.drop(key);
    this.configCache.clear();
  }

  /**
   * Read-only hint from the last `tools/list`, without starting the server. When
   * a server never advertised annotations the answer stays unknown, not true.
   */
  readOnlyHint(serverName: string, toolName: string, projectDir?: string): boolean | undefined {
    return this.entries.get(keyOf(serverName, projectDir ?? ""))?.client.toolDescriptor(toolName)?.readOnly;
  }

  private async entry(serverName: string, projectDir?: string): Promise<Entry> {
    const loaded = this.load(projectDir);
    const spec = loaded.servers.find((server) => server.name === serverName);
    if (!spec) {
      const names = loaded.servers.map((server) => server.name);
      const skipped = loaded.skipped.find((server) => server.name === serverName);
      if (skipped) throw new Error(`MCP server "${serverName}" is not usable: ${skipped.reason}`);
      throw new Error(
        names.length > 0
          ? `Unknown MCP server "${serverName}". Available: ${names.join(", ")}`
          : "No MCP servers are configured (see ~/.bb/mcp.json).",
      );
    }

    const key = keyOf(serverName, projectDir ?? "");
    const existing = this.entries.get(key);
    if (existing && existing.client.running) return existing;

    const client = new McpStdioClient({
      command: spec.command,
      args: spec.args,
      env: spec.env,
      cwd: projectDir,
      clientName: "bb-commandcode-api",
      // Servers that honour MCP roots resolve workspace paths themselves instead
      // of demanding absolute ones.
      roots: projectDir ? [projectDir] : undefined,
    });
    await client.start();
    const entry: Entry = { client, spec, lastUsedAt: Date.now(), idleTimer: null };
    this.entries.set(key, entry);
    this.scheduleIdle(key, entry);
    return entry;
  }

  private touch(key: string, entry: Entry): void {
    entry.lastUsedAt = Date.now();
    this.scheduleIdle(key, entry);
  }

  private scheduleIdle(key: string, entry: Entry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    const timer = setTimeout(() => {
      if (Date.now() - entry.lastUsedAt < IDLE_TTL_MS) {
        this.scheduleIdle(key, entry);
        return;
      }
      this.drop(key);
    }, IDLE_TTL_MS);
    timer.unref?.();
    entry.idleTimer = timer;
  }

  private drop(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    this.entries.delete(key);
    entry.client.close();
  }
}

export const mcpManager = new McpManager();
