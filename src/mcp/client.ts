import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { pathToFileURL } from "node:url";

export interface McpServerInfo {
  name: string;
  version?: string;
  title?: string;
  /** Optional self-description a server may send at `initialize`. */
  instructions?: string;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  title?: string;
  inputSchema: Record<string, unknown>;
  /** From `annotations`; servers rarely send these, so treat absence as unknown. */
  readOnly?: boolean;
  destructive?: boolean;
}

export interface McpToolCallResult {
  text: string;
  isError: boolean;
}

export interface McpStdioClientOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  clientName?: string;
  clientVersion?: string;
  /** Advertised through `roots/list`, so servers resolve workspace paths. */
  roots?: string[];
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  timeoutMs: number;
  resetTimer(): void;
  progressToken: string;
}

interface JsonRpcMessage {
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const STDERR_TAIL_LINES = 20;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** MCP progress is opt-in per request, keyed by a token the client chooses. */
function withProgressToken(params: unknown, token: string): unknown {
  const record = asRecord(params);
  if (!record) return params;
  const meta = asRecord(record._meta) ?? {};
  return { ...record, _meta: { ...meta, progressToken: token } };
}

/**
 * `initialize` carries the only self-description MCP offers: serverInfo (name,
 * version, optional title) plus optional free-form instructions. Most servers
 * send just the name and version, so callers must not assume there is prose.
 */
function readServerInfo(handshake: Record<string, unknown> | null): McpServerInfo | null {
  if (!handshake) return null;
  const info = asRecord(handshake.serverInfo);
  const instructions = typeof handshake.instructions === "string" ? handshake.instructions.trim() : "";
  const name = typeof info?.name === "string" ? info.name : undefined;
  const title = typeof info?.title === "string" ? info.title : undefined;
  const version = typeof info?.version === "string" ? info.version : undefined;
  if (!name && !title && instructions === "") return null;
  return {
    name: name ?? title ?? "unknown",
    ...(version ? { version } : {}),
    ...(title ? { title } : {}),
    ...(instructions ? { instructions } : {}),
  };
}

/**
 * One line of MCP tool output as text. Content blocks other than text are kept
 * as JSON so nothing silently disappears from the model's view.
 */
export function renderToolResult(result: unknown): string {
  const record = asRecord(result);
  const content = record?.content;
  if (Array.isArray(content) && content.length > 0) {
    const parts: string[] = [];
    for (const block of content) {
      const item = asRecord(block);
      if (!item) {
        parts.push(String(block));
        continue;
      }
      if (item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else {
        parts.push(JSON.stringify(item));
      }
    }
    return parts.join("\n");
  }
  if (record && typeof record.toolResult === "string") return record.toolResult;
  return JSON.stringify(result ?? null);
}

/**
 * Minimal MCP client for the stdio transport: one child process, newline
 * delimited JSON-RPC, request ids matched per call, and a bounded stderr tail
 * so a misbehaving server explains itself instead of hanging a turn.
 */
export class McpStdioClient {
  private readonly options: Required<Pick<McpStdioClientOptions, "command">> & McpStdioClientOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly pendingByProgress = new Map<string, number>();
  private readonly toolIndex = new Map<string, McpToolDescriptor>();
  private stdoutBuffer = "";
  private stderrTail: string[] = [];
  private info: McpServerInfo | null = null;
  private exited: { code: number | null; signal: string | null } | null = null;
  private startPromise: Promise<void> | null = null;

  constructor(options: McpStdioClientOptions) {
    this.options = options as McpStdioClient["options"];
  }

  get stderr(): string {
    return this.stderrTail.join("\n");
  }

  /** What the server said about itself during the handshake, if anything. */
  get serverInfo(): McpServerInfo | null {
    return this.info;
  }

  /** Tool annotations seen in the last `tools/list`, for read-only classification. */
  toolDescriptor(name: string): McpToolDescriptor | undefined {
    return this.toolIndex.get(name);
  }

  get running(): boolean {
    return this.child !== null && this.exited === null;
  }

  /** Starts the server and completes the MCP handshake. Idempotent. */
  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal();
    try {
      await this.startPromise;
    } catch (error) {
      this.close();
      this.startPromise = null;
      throw error;
    }
  }

  private async startInternal(): Promise<void> {
    if (this.exited) throw new Error(this.exitMessage());

    const env = { ...process.env, ...(this.options.env ?? {}) };
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.options.command, this.options.args ?? [], {
        cwd: this.options.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      throw new Error(`could not start MCP server: ${(error as Error).message}`);
    }
    this.child = child;

    child.on("error", (error: Error) => {
      this.exited = { code: null, signal: null };
      this.failAll(new Error(`MCP server error: ${error.message}`));
    });
    child.on("exit", (code, signal) => {
      this.exited = { code, signal };
      this.failAll(new Error(this.exitMessage()));
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.onStderr(chunk));

    const startupTimeout = this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const handshake = asRecord(
      await this.request(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { roots: { listChanged: false } },
          clientInfo: {
            name: this.options.clientName ?? "bb-commandcode-api",
            version: this.options.clientVersion ?? "0.0.0",
          },
        },
        startupTimeout,
      ),
    );
    this.info = readServerInfo(handshake);
    this.notify("notifications/initialized", {});
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    const tools: McpToolDescriptor[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const result = asRecord(
        await this.request("tools/list", cursor ? { cursor } : {}, this.options.requestTimeoutMs),
      );
      const rawTools = Array.isArray(result?.tools) ? (result?.tools as unknown[]) : [];
      for (const raw of rawTools) {
        const tool = asRecord(raw);
        if (!tool || typeof tool.name !== "string") continue;
        const annotations = asRecord(tool.annotations);
        const descriptor: McpToolDescriptor = {
          name: tool.name,
          ...(typeof tool.description === "string" ? { description: tool.description } : {}),
          ...(typeof tool.title === "string" ? { title: tool.title } : {}),
          inputSchema: asRecord(tool.inputSchema) ?? { type: "object", properties: {} },
          ...(typeof annotations?.readOnlyHint === "boolean"
            ? { readOnly: annotations.readOnlyHint }
            : {}),
          ...(typeof annotations?.destructiveHint === "boolean"
            ? { destructive: annotations.destructiveHint }
            : {}),
        };
        this.toolIndex.set(descriptor.name, descriptor);
        tools.push(descriptor);
      }
      const next = result?.nextCursor;
      if (typeof next !== "string" || next === "") break;
      cursor = next;
    }
    return tools;
  }

  async callTool(name: string, args: unknown): Promise<McpToolCallResult> {
    const result = await this.request(
      "tools/call",
      { name, arguments: args ?? {} },
      this.options.requestTimeoutMs,
    );
    const record = asRecord(result);
    return {
      text: renderToolResult(result),
      isError: record?.isError === true,
    };
  }

  close(): void {
    const child = this.child;
    this.child = null;
    if (!child || this.exited) {
      this.failAll(new Error("MCP client closed"));
      return;
    }
    this.failAll(new Error("MCP client closed"));
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }

  private exitMessage(): string {
    const detail = this.stderr.trim();
    const status = this.exited
      ? this.exited.signal
        ? `signal ${this.exited.signal}`
        : `code ${this.exited.code ?? "unknown"}`
      : "unknown status";
    return detail ? `MCP server exited (${status}): ${detail}` : `MCP server exited (${status})`;
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let index = this.stdoutBuffer.indexOf("\n");
    while (index >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line !== "") this.handleMessage(line);
      index = this.stdoutBuffer.indexOf("\n");
    }
    if (this.stdoutBuffer.length > 8 * 1024 * 1024) {
      this.stdoutBuffer = "";
      this.failAll(new Error("MCP server sent an oversized message"));
    }
  }

  private onStderr(chunk: string): void {
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      this.stderrTail.push(line.trim().slice(0, 500));
      if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
    }
  }

  private handleMessage(line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }

    if (message.id === undefined || message.id === null) {
      this.handleNotification(message);
      return;
    }
    // A server may call the client (`roots/list`, `ping`, sampling); those carry
    // both an id and a method and are not answers to anything we asked.
    if (typeof message.method === "string") {
      this.handleServerRequest(message);
      return;
    }

    const id = typeof message.id === "number" ? message.id : Number(message.id);
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    this.pendingByProgress.delete(pending.progressToken);
    clearTimeout(pending.timer);
    if (message.error) {
      const code = message.error.code ?? "error";
      pending.reject(new Error(`${code}: ${message.error.message ?? "request failed"}`));
      return;
    }
    pending.resolve(message.result ?? null);
  }

  /** Drop notifications we cannot act on; progress keeps a long call alive. */
  private handleNotification(message: JsonRpcMessage): void {
    if (message.method !== "notifications/progress") return;
    const token = asRecord(message.params)?.progressToken;
    if (typeof token !== "string") return;
    const id = this.pendingByProgress.get(token);
    if (id === undefined) return;
    this.pending.get(id)?.resetTimer();
  }

  private handleServerRequest(message: JsonRpcMessage): void {
    const id = message.id as number | string;
    const method = message.method as string;
    if (method === "ping") {
      this.writeMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "roots/list") {
      this.writeMessage({ jsonrpc: "2.0", id, result: { roots: this.rootsPayload() } });
      return;
    }
    // Sampling and elicitation would need model access or a UI; answer anyway so
    // the server does not sit waiting for a reply that never comes.
    this.writeMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32_601, message: `Unsupported client method: ${method}` },
    });
  }

  private rootsPayload(): Array<{ uri: string; name: string }> {
    const paths = this.options.roots ?? (this.options.cwd ? [this.options.cwd] : []);
    return paths.map((path) => ({ uri: pathToFileURL(path).href, name: path }));
  }

  private notify(method: string, params: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  private writeMessage(message: Record<string, unknown>): void {
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      /* the exit handler reports this */
    }
  }

  private request(method: string, params: unknown, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<unknown> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("MCP server is not running"));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<unknown>((resolve, reject) => {
      const pending = this.makePending(id, method, timeoutMs, resolve, reject);
      this.pending.set(id, pending);
      this.pendingByProgress.set(pending.progressToken, id);
      try {
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id,
            method,
            params: withProgressToken(params, pending.progressToken),
          })}\n`,
        );
      } catch (error) {
        this.pending.delete(id);
        this.pendingByProgress.delete(pending.progressToken);
        clearTimeout(pending.timer);
        reject(new Error(`${method} could not be sent: ${(error as Error).message}`));
      }
    });
  }

  /**
   * Arms a timer that a `notifications/progress` message can reset. Without it a
   * tool that streams progress for minutes still trips the fixed timeout.
   */
  private makePending(
    id: number,
    method: string,
    timeoutMs: number,
    resolve: (value: unknown) => void,
    reject: (error: Error) => void,
  ): Pending {
    const effective = Math.max(1000, timeoutMs);
    const pending: Pending = {
      resolve,
      reject,
      timeoutMs: effective,
      progressToken: `p${id}`,
      timer: setTimeout(() => {}, 0),
      resetTimer: () => {},
    };
    const arm = () => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.pendingByProgress.delete(pending.progressToken);
        reject(new Error(`${method} timed out after ${effective}ms`));
      }, effective);
      timer.unref?.();
      return timer;
    };
    clearTimeout(pending.timer);
    pending.timer = arm();
    pending.resetTimer = () => {
      clearTimeout(pending.timer);
      pending.timer = arm();
    };
    return pending;
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}
