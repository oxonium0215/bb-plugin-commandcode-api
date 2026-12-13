import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  createPendingToolCallTracker,
  DeltaItemShape,
  DynamicTool,
  PermissionMode,
} from "@get-bb/plugin-sdk/provider-bridge";
import type { GatewayToolDef } from "./gateway.js";
import type { ApprovalOutcome } from "./approvals.js";
import { mcpManager } from "./mcp/manager.js";
import { inferImageMimeType, isImageFilePath, MAX_VISION_IMAGE_BYTES } from "./vision.js";

export type PendingToolCallTracker = ReturnType<typeof createPendingToolCallTracker>;

const MAX_READ_BYTES = 48_000;
const MAX_CMD_OUTPUT_CHARS = 24_000;
const DEFAULT_READ_LINES = 400;
const DEFAULT_BASH_TIMEOUT_MS = 120_000;
const DEFAULT_AUTO_BACKGROUND_MS = 30_000;
const AUTO_BACKGROUND_ENV = "BB_CCAPI_AUTO_BACKGROUND_MS";
/** `bb terminal-job --help` is a capability check, not work: keep it short. */
const BB_TERMINAL_JOB_PROBE_MS = 5_000;
/** Starting a job only enqueues it, but the CLI is a node process on a cold start. */
const BB_TERMINAL_JOB_RUN_MS = 20_000;
const BB_TERMINAL_JOB_TITLE_CHARS = 60;
const BB_TERMINAL_JOB_FALLBACK_DIR = "bb-ccapi-terminal-jobs";
/** `bb terminal --help` is the capability check for terminal sessions. */
const BB_TERMINAL_PROBE_MS = 5_000;
/** Creating a terminal is one round trip to the daemon on a cold bb start. */
const BB_TERMINAL_CREATE_MS = 20_000;
const BB_TERMINAL_SEND_MS = 20_000;
const BB_TERMINAL_OUTPUT_MS = 15_000;
/** The shell needs a moment to print its prompt before the first read is useful. */
const BB_TERMINAL_READY_MS = 600;
const BB_TERMINAL_INITIAL_OUTPUT_BYTES = 2_000;
const BB_TERMINAL_INITIAL_OUTPUT_CHARS = 1_500;
/** Scripts live beside the detached logs, outside every workspace. */
const BB_TERMINAL_SCRIPT_DIR = "bb-ccapi-bg";
/** `where.exe bb` only ever runs once per process. */
const BB_WHERE_TIMEOUT_MS = 5_000;
const SKIP_DIRS = new Set([".git", "node_modules", "target", ".next", ".venv", "__pycache__"]);

/**
 * How long a `bash` command may run before it is moved to the background, so a
 * server that never exits cannot pin the turn forever. An explicit setting wins
 * over the environment, which wins over the default. 0 or negative disables the
 * promotion.
 */
export function resolveAutoBackgroundMs(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit)) {
    return explicit > 0 ? Math.floor(explicit) : 0;
  }
  const raw = process.env[AUTO_BACKGROUND_ENV];
  if (raw !== undefined && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed > 0 ? Math.floor(parsed) : 0;
  }
  return DEFAULT_AUTO_BACKGROUND_MS;
}

export type BackgroundTarget = "foreground" | "job" | "terminal" | "detached";
export type BackgroundResolution = { target: BackgroundTarget } | { error: string };

/**
 * `background` decides where the command runs: foreground (the turn waits, and
 * the auto-background threshold applies), a bb terminal job (tracked, with a
 * completion message), a bb terminal session (tracked, on hosts whose terminal
 * CLI works but whose terminal-job plugin does not), or a detached process with
 * a log file.
 */
export function resolveBackgroundTarget(input: {
  requested: unknown;
  platform: NodeJS.Platform;
  jobAvailable: boolean;
  /** Omitted means "not known to work here", i.e. unavailable. */
  terminalAvailable?: boolean;
}): BackgroundResolution {
  const { requested, jobAvailable, platform } = input;
  const terminalAvailable = input.terminalAvailable === true;
  if (requested === undefined || requested === null || requested === false) {
    return { target: "foreground" };
  }
  if (requested === true) {
    // A dev server wants to be tracked when bb can do it, detached otherwise.
    return { target: jobAvailable ? "job" : terminalAvailable ? "terminal" : "detached" };
  }
  if (requested === "job") {
    if (jobAvailable) return { target: "job" };
    const reason =
      platform === "win32"
        ? "the terminal-jobs plugin does not support Windows targets"
        : "the bb CLI has no terminal-job command";
    return { error: `bb terminal-job is not available here (${reason}); use background: "detached".` };
  }
  if (requested === "terminal") {
    if (terminalAvailable) return { target: "terminal" };
    return {
      error: 'bb terminal sessions are not available here; use background: "detached".',
    };
  }
  if (requested === "detached") {
    return { target: "detached" };
  }
  return { error: 'background must be true, false, "job", "terminal", or "detached".' };
}

export interface ToolRunContext {
  cwd: string;
  permissionMode: PermissionMode;
  /** BB's scope for this turn; `full` lifts the workspace boundary. */
  permissionScope?: string;
  /** Extra writable roots BB adds to the workspace boundary. */
  extraWriteRoots?: readonly string[];
  /**
   * Set only when BB's `permissionEscalation` allows prompting, so a tool that
   * would leave the workspace asks instead of refusing. Absent means deny.
   */
  requestWriteApproval?: (args: {
    reason: string;
    itemId: string;
    path?: string;
    command?: string;
  }) => Promise<ApprovalOutcome>;
  /** Records an `allow_for_session` decision as a writable root for the thread. */
  grantWriteRoot?: (root: string) => void;
  /** Provider item id of the tool call in flight, used as the approval subject. */
  currentItemId?: string;
  threadId: string;
  providerThreadId: string;
  disallowedTools: ReadonlySet<string>;
  dynamicTools: readonly DynamicTool[];
  toolCallTracker: PendingToolCallTracker;
  signal: AbortSignal;
  /**
   * Milliseconds a `bash` command may run before it is detached into the
   * background; 0 or less keeps it in the foreground. Unset reads
   * BB_CCAPI_AUTO_BACKGROUND_MS, then the 30s default.
   */
  autoBackgroundMs?: number;
  onOutputDelta?: (text: string) => void;
  analyzeImage?: (args: { path: string; bytes: Buffer; mimeType: string }) => Promise<string>;
}

export interface ToolExecutionOutcome {
  output: string;
  isError: boolean;
  readOnly: boolean;
  uiItem: DeltaItemShape;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asBoolean(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function resolveTargetPath(cwd: string, rawPath: string): string {
  return isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath);
}

export interface WriteBoundary {
  cwd: string;
  permissionMode: string;
  permissionScope?: string;
  extraRoots: readonly string[];
}

export interface WriteEscalation {
  request: (args: {
    reason: string;
    itemId: string;
    path?: string;
    command?: string;
  }) => Promise<ApprovalOutcome>;
  grant: (root: string) => void;
  itemId: string;
  /** Root granted for the session when BB answers `allow_for_session`. */
  grantRoot: string;
  /** Set for bash: the subject is the command, not a path. */
  command?: string;
}

/**
 * What this provider actually enforces: file tools may only touch paths inside
 * the workspace (or a root BB added to it), unless the turn runs with `full`
 * permissions (BB sends `permissionMode: "full"` and `permissionScope: "full"`
 * together). Returns the refusal message, or null when allowed.
 */
export function checkWriteBoundary(boundary: WriteBoundary, absPath: string): string | null {
  if (boundary.permissionMode === "full") return null;
  if (boundary.permissionScope === "full") return null;
  for (const root of [boundary.cwd, ...boundary.extraRoots]) {
    const rel = relative(resolve(root), absPath);
    const escapes = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
    if (!escapes) return null;
  }
  return `Permission denied: "${absPath}" is outside the writable roots (${boundary.cwd}) in ${boundary.permissionMode} mode.`;
}

function writeBoundaryOf(ctx: ToolRunContext): WriteBoundary {
  return {
    cwd: ctx.cwd,
    permissionMode: ctx.permissionMode,
    permissionScope: ctx.permissionScope,
    extraRoots: ctx.extraWriteRoots ?? [],
  };
}

/**
 * The boundary decision, with BB asked first when the turn allows prompts.
 * Returns the refusal message, or null when the write may proceed.
 */
export async function resolveWriteBoundary(args: {
  boundary: WriteBoundary;
  absPath: string;
  escalation?: WriteEscalation;
}): Promise<string | null> {
  const refusal = checkWriteBoundary(args.boundary, args.absPath);
  if (refusal === null) return null;
  if (args.escalation === undefined) return refusal;

  const { escalation } = args;
  const outcome = await escalation.request({
    reason: refusal,
    itemId: escalation.itemId,
    ...(escalation.command === undefined ? { path: args.absPath } : { command: escalation.command }),
  });
  if (outcome.decision === "deny") {
    // A broken round trip and a deliberate refusal look the same to the model
    // unless the bridge error is spelled out, and then nothing can be diagnosed.
    return outcome.failure === undefined
      ? `${refusal} BB declined the approval request.`
      : `${refusal} BB rejected the approval request: ${outcome.failure}`;
  }
  if (outcome.decision === "allow_for_session") escalation.grant(escalation.grantRoot);
  return null;
}

async function escalateWrite(
  ctx: ToolRunContext,
  absPath: string,
  opts: { grantRoot: string; command?: string },
): Promise<string | null> {
  const escalation: WriteEscalation | undefined =
    ctx.requestWriteApproval === undefined || ctx.currentItemId === undefined
      ? undefined
      : {
          request: ctx.requestWriteApproval,
          grant: (root) => ctx.grantWriteRoot?.(root),
          itemId: ctx.currentItemId,
          grantRoot: opts.grantRoot,
          ...(opts.command === undefined ? {} : { command: opts.command }),
        };
  return resolveWriteBoundary({ boundary: writeBoundaryOf(ctx), absPath, ...(escalation ? { escalation } : {}) });
}

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replaceAll("\\", "/");
  let re = "^";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i]!;
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const close = norm.indexOf("}", i);
      if (close !== -1) {
        const alts = norm
          .slice(i + 1, close)
          .split(",")
          .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        re += `(?:${alts.join("|")})`;
        i = close + 1;
      } else {
        re += "\\{";
        i += 1;
      }
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re, process.platform === "win32" ? "i" : "");
}

function collectFiles(root: string, maxFiles = 10_000): string[] {
  const results: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0 && results.length < maxFiles) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) {
          stack.push(resolve(dir, ent.name));
        }
      } else if (ent.isFile()) {
        results.push(resolve(dir, ent.name));
      }
    }
  }
  return results;
}

const BUILTIN_TOOLS: readonly GatewayToolDef[] = [
  {
    name: "read_file",
    description:
      "Read a text file with 1-based line numbers (use start_line/end_line for large files) or inspect an image file via vision analysis.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path (relative to cwd or absolute)." },
        start_line: { type: "integer", description: "1-based start line (default 1)." },
        end_line: { type: "integer", description: "1-based end line inclusive." },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Create a new file or overwrite an existing file with content.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target file path." },
        content: { type: "string", description: "Full file contents to write." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Apply one or more exact string replacements atomically to a file. Pass either old_text/new_text or edits array.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target file path." },
        old_text: { type: "string", description: "Exact text to replace (single edit)." },
        new_text: { type: "string", description: "Replacement text (single edit)." },
        replace_all: { type: "boolean", description: "Replace all occurrences instead of requiring unique match." },
        edits: {
          type: "array",
          description: "Multiple sequential replacements in the same file.",
          items: {
            type: "object",
            properties: {
              old_text: { type: "string" },
              new_text: { type: "string" },
              replace_all: { type: "boolean" },
            },
            required: ["old_text", "new_text"],
          },
        },
      },
      required: ["path"],
    },
  },
  {
    name: "grep",
    description: "Search file contents using ripgrep (fast literal or regex search).",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Text or regex pattern to search." },
        path: { type: "string", description: "File or directory to search (default cwd)." },
        glob: { type: "string", description: "Optional glob filter (e.g. '*.ts')." },
        regex: { type: "boolean", description: "Treat pattern as regex (default false = literal)." },
        case_sensitive: { type: "boolean", description: "Case-sensitive search (default true)." },
        files_only: { type: "boolean", description: "Return matching file paths only." },
        max_results: { type: "integer", description: "Maximum matches to return (default 60)." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "glob",
    description: "List files matching a glob pattern (or directory contents).",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern like '**/*.ts' or '*'." },
        path: { type: "string", description: "Root directory (default cwd)." },
        max_results: { type: "integer", description: "Maximum paths to return (default 150)." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "bash",
    description:
      "Execute a shell command (PowerShell on Windows, bash on Unix). For verbose outputs like cargo test / git diff, prefer prefixing with `rtk <cmd>` when available. Start long-running processes such as dev servers with `background: true` instead of letting the turn wait on them: bb tracks the command (as a terminal job, or as a terminal session) when it can.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run." },
        cwd: { type: "string", description: "Working directory (default workspace cwd)." },
        timeout_ms: { type: "integer", description: "Timeout in ms (default 120000)." },
        background: {
          // anyOf rather than a union `type` array: the Responses backend is
          // stricter than JSON Schema here, and the other tools all use anyOf.
          anyOf: [{ type: "boolean" }, { type: "string", enum: ["job", "terminal", "detached"] }],
          description:
            'true starts the command tracked when bb can track it — a terminal job where that plugin is available, otherwise a bb terminal session on Windows — and detached with a log file when neither is; "job" requires a tracked job; "terminal" requires a bb terminal session; "detached" always uses a detached process with a log file. Omit it for foreground execution, which moves to the background after the auto-background threshold.',
        },
      },
      required: ["command"],
    },
  },
];

const MCP_TOOL_DEFINITIONS: readonly GatewayToolDef[] = [
  {
    name: "mcp_list",
    description:
      "List the MCP servers this host has configured and the tools each one exposes, with their input schemas. Call this before mcp_call so you pass the right arguments.",
    parameters: {
      type: "object",
      properties: {
        server: {
          type: "string",
          description: "Only inspect this server (default: every configured server).",
        },
      },
    },
  },
  {
    name: "mcp_call",
    description:
      "Call a tool on a configured MCP server. Use mcp_list first to get the server name, tool name and argument schema. MCP tools run outside the workspace with your credentials, so a call can have side effects the workspace permission mode does not gate.",
    parameters: {
      type: "object",
      properties: {
        server: { type: "string", description: "MCP server name, as reported by mcp_list." },
        tool: { type: "string", description: "Tool name on that server." },
        arguments: {
          type: "object",
          description: "Arguments object matching the tool's input schema.",
        },
      },
      required: ["server", "tool"],
    },
  },
];

function mcpToolDefinitions(disallowedTools: ReadonlySet<string>, projectDir?: string): GatewayToolDef[] {
  if (!mcpManager.hasServers(projectDir)) return [];
  return MCP_TOOL_DEFINITIONS.filter((tool) => !disallowedTools.has(tool.name));
}

export function buildToolDefinitions(
  dynamicTools: readonly DynamicTool[],
  disallowedTools: ReadonlySet<string>,
  projectDir?: string,
): GatewayToolDef[] {
  const builtins = BUILTIN_TOOLS.filter((t) => !disallowedTools.has(t.name));
  const builtinNames = new Set(builtins.map((t) => t.name));
  const mcpTools = mcpToolDefinitions(disallowedTools, projectDir);
  const reservedNames = new Set([...builtinNames, ...mcpTools.map((t) => t.name)]);
  const extra: GatewayToolDef[] = dynamicTools
    .filter((t) => !reservedNames.has(t.name) && !disallowedTools.has(t.name))
    .map((t) => ({
      name: t.name,
      description: t.description,
      parameters:
        typeof t.inputSchema === "object" && t.inputSchema !== null && !Array.isArray(t.inputSchema)
          ? (t.inputSchema as Record<string, unknown>)
          : { type: "object", properties: {} },
    }));
  return [...builtins, ...mcpTools, ...extra];
}

export function isReadOnlyToolName(name: string): boolean {
  return name === "read_file" || name === "grep" || name === "glob" || name === "mcp_list";
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.65);
  const tail = Math.floor(maxChars * 0.25);
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n\n... [${omitted} chars truncated] ...\n\n${text.slice(text.length - tail)}`;
}

async function execReadFile(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolExecutionOutcome> {
  const rawPath = asString(args.path);
  if (!rawPath) {
    return {
      output: "Missing required parameter: path",
      isError: true,
      readOnly: true,
      uiItem: { type: "fileRead", path: "" },
    };
  }
  const absPath = resolveTargetPath(ctx.cwd, rawPath);
  const uiItem: DeltaItemShape = { type: "fileRead", path: absPath };
  try {
    if (isImageFilePath(absPath)) {
      const st = statSync(absPath);
      if (st.size > MAX_VISION_IMAGE_BYTES) {
        return {
          output: `Image file ${absPath} is ${st.size} bytes (exceeds ${MAX_VISION_IMAGE_BYTES} byte limit).`,
          isError: true,
          readOnly: true,
          uiItem,
        };
      }
      const bytes = readFileSync(absPath);
      if (ctx.analyzeImage) {
        const analysis = await ctx.analyzeImage({
          path: absPath,
          bytes,
          mimeType: inferImageMimeType(absPath),
        });
        return {
          output: truncateText(analysis, MAX_READ_BYTES),
          isError: false,
          readOnly: true,
          uiItem,
        };
      }
      return {
        output: `Image file at ${absPath} (${bytes.length} bytes). Image recognition is currently disabled or unavailable.`,
        isError: false,
        readOnly: true,
        uiItem,
      };
    }

    const content = readFileSync(absPath, "utf8");
    const lines = content.split(/\r?\n/);
    const start = Math.max(1, Math.floor(asNumber(args.start_line) ?? 1));
    const end = Math.min(lines.length, Math.floor(asNumber(args.end_line) ?? start + DEFAULT_READ_LINES - 1));
    if (start > lines.length) {
      return {
        output: `File has ${lines.length} lines; start_line ${start} is past EOF.`,
        isError: true,
        readOnly: true,
        uiItem,
      };
    }
    if (end < start) {
      // Silently printing an empty range looks like an empty file.
      return {
        output: `end_line ${end} is before start_line ${start}; nothing to show.`,
        isError: true,
        readOnly: true,
        uiItem,
      };
    }
    const slice = lines.slice(start - 1, end);
    let body = `Showing lines ${start}-${end} of ${lines.length} (${absPath}):\n`;
    for (let i = 0; i < slice.length; i += 1) {
      body += `${start + i}: ${slice[i]}\n`;
    }
    return {
      output: truncateText(body.trimEnd(), MAX_READ_BYTES),
      isError: false,
      readOnly: true,
      uiItem,
    };
  } catch (err) {
    return {
      output: `Failed to read ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
      readOnly: true,
      uiItem,
    };
  }
}

async function execWriteFile(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolExecutionOutcome> {
  const rawPath = asString(args.path);
  const content = asString(args.content);
  if (!rawPath || content === undefined) {
    return {
      output: "Missing required parameters: path and content",
      isError: true,
      readOnly: false,
      uiItem: { type: "fileChange", changes: [] },
    };
  }
  const absPath = resolveTargetPath(ctx.cwd, rawPath);
  const permErr = await escalateWrite(ctx, absPath, { grantRoot: dirname(absPath) });
  if (permErr) {
    return {
      output: permErr,
      isError: true,
      readOnly: false,
      uiItem: { type: "fileChange", changes: [{ path: absPath, kind: "update" }] },
    };
  }
  let oldText: string | undefined;
  let kind: "add" | "update" = "add";
  try {
    oldText = readFileSync(absPath, "utf8");
    kind = "update";
  } catch {
    kind = "add";
  }
  try {
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
    return {
      output: `Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${absPath}`,
      isError: false,
      readOnly: false,
      uiItem: {
        type: "fileChange",
        changes: [
          {
            path: absPath,
            kind,
            ...(oldText !== undefined && oldText.length <= 16_000 ? { oldText } : {}),
            ...(content.length <= 16_000 ? { newText: content } : {}),
          },
        ],
      },
    };
  } catch (err) {
    return {
      output: `Failed to write ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
      readOnly: false,
      uiItem: { type: "fileChange", changes: [{ path: absPath, kind }] },
    };
  }
}

async function execEditFile(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolExecutionOutcome> {
  const rawPath = asString(args.path);
  if (!rawPath) {
    return {
      output: "Missing required parameter: path",
      isError: true,
      readOnly: false,
      uiItem: { type: "fileChange", changes: [] },
    };
  }
  const absPath = resolveTargetPath(ctx.cwd, rawPath);
  const permErr = await escalateWrite(ctx, absPath, { grantRoot: dirname(absPath) });
  if (permErr) {
    return {
      output: permErr,
      isError: true,
      readOnly: false,
      uiItem: { type: "fileChange", changes: [{ path: absPath, kind: "update" }] },
    };
  }

  const hunks: Array<{ oldText: string; newText: string; replaceAll: boolean }> = [];
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (typeof item === "object" && item !== null) {
        const rec = item as Record<string, unknown>;
        const oldText = asString(rec.old_text);
        const newText = asString(rec.new_text);
        if (oldText !== undefined && newText !== undefined) {
          hunks.push({ oldText, newText, replaceAll: asBoolean(rec.replace_all) === true });
        }
      }
    }
  } else {
    const oldText = asString(args.old_text);
    const newText = asString(args.new_text);
    if (oldText !== undefined && newText !== undefined) {
      hunks.push({ oldText, newText, replaceAll: asBoolean(args.replace_all) === true });
    }
  }

  if (hunks.length === 0) {
    return {
      output: "Provide old_text/new_text or a non-empty edits array.",
      isError: true,
      readOnly: false,
      uiItem: { type: "fileChange", changes: [{ path: absPath, kind: "update" }] },
    };
  }

  let original: string;
  try {
    original = readFileSync(absPath, "utf8");
  } catch (err) {
    return {
      output: `Failed to read ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
      readOnly: false,
      uiItem: { type: "fileChange", changes: [{ path: absPath, kind: "update" }] },
    };
  }

  let current = original;
  let totalReplacements = 0;
  for (let i = 0; i < hunks.length; i += 1) {
    const { oldText, newText, replaceAll } = hunks[i]!;
    if (oldText.length === 0) {
      return {
        output: `Edit #${i + 1} failed: old_text must not be empty.`,
        isError: true,
        readOnly: false,
        uiItem: { type: "fileChange", changes: [{ path: absPath, kind: "update" }] },
      };
    }
    const firstIdx = current.indexOf(oldText);
    if (firstIdx === -1) {
      return {
        output: `Edit #${i + 1} failed: target block not found in ${absPath}.`,
        isError: true,
        readOnly: false,
        uiItem: { type: "fileChange", changes: [{ path: absPath, kind: "update" }] },
      };
    }
    if (replaceAll) {
      const parts = current.split(oldText);
      totalReplacements += parts.length - 1;
      current = parts.join(newText);
    } else {
      const secondIdx = current.indexOf(oldText, firstIdx + oldText.length);
      if (secondIdx !== -1) {
        return {
          output: `Edit #${i + 1} failed: target block matched multiple locations; include more surrounding context or pass replace_all: true.`,
          isError: true,
          readOnly: false,
          uiItem: { type: "fileChange", changes: [{ path: absPath, kind: "update" }] },
        };
      }
      current = current.slice(0, firstIdx) + newText + current.slice(firstIdx + oldText.length);
      totalReplacements += 1;
    }
  }

  writeFileSync(absPath, current, "utf8");
  return {
    output: `Applied ${totalReplacements} replacement(s) in ${absPath}.`,
    isError: false,
    readOnly: false,
    uiItem: {
      type: "fileChange",
      changes: [
        {
          path: absPath,
          kind: "update",
          ...(original.length <= 16_000 ? { oldText: original } : {}),
          ...(current.length <= 16_000 ? { newText: current } : {}),
        },
      ],
    },
  };
}

function runSubprocess(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
  onOutputDelta?: (text: string) => void,
): Promise<{ code: number | null; output: string; timedOut: boolean; aborted: boolean; spawnError: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, [...args], {
      cwd,
      env: process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let spawnError = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const killTree = () => {
      if (!child.pid) return;
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill failure on exited child.
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      killTree();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (stdout.length < 256_000) stdout += text;
      onOutputDelta?.(text);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (stderr.length < 256_000) stderr += text;
      onOutputDelta?.(text);
    });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const combined = [spawnError, stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
      resolvePromise({ code, output: combined, timedOut, aborted, spawnError });
    };

    child.on("error", (err) => {
      // Without this the caller only saw "exit code 1" and had no idea why.
      spawnError = `Failed to start ${command}: ${err.message}`;
      finish(1);
    });
    child.on("close", (code) => finish(code));
  });
}

interface BashSubprocessResult {
  code: number | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError: string;
  promoted: boolean;
  pid: number | null;
  logPath: string | null;
}

/**
 * `runSubprocess` plus the escape hatch bash needs: a command that outlives its
 * grace period is moved to the background instead of being killed, so a server
 * can keep running after the tool call returns. The pipes stay drained into the
 * log file: an unread pipe would block the child.
 */
function runBashSubprocess(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
  onOutputDelta: ((text: string) => void) | undefined,
  promotion: { afterMs: number; logPath: string } | null,
): Promise<BashSubprocessResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, [...args], {
      cwd,
      env: process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let spawnError = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let log: ReturnType<typeof createWriteStream> | null = null;

    const killTree = () => {
      if (!child.pid) return;
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill failure on exited child.
        }
      }
    };

    const combinedOutput = () =>
      [spawnError, stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");

    let promoteTimer: ReturnType<typeof setTimeout> | null = null;

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      killTree();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (promoteTimer) clearTimeout(promoteTimer);
      signal.removeEventListener("abort", onAbort);
      resolvePromise({
        code,
        output: combinedOutput(),
        timedOut,
        aborted,
        spawnError,
        promoted: false,
        pid: child.pid ?? null,
        logPath: null,
      });
    };

    // Promote once the grace period is up: stop watching the clock and the turn,
    // hand the output already collected to the log, and keep the child alive.
    const promote = () => {
      if (settled || !promotion) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const stream = createWriteStream(promotion.logPath, { flags: "a" });
      stream.on("error", () => {});
      log = stream;
      const soFar = combinedOutput();
      if (soFar) stream.write(`${soFar}\n`);
      resolvePromise({
        code: null,
        output: soFar,
        timedOut: false,
        aborted: false,
        spawnError: "",
        promoted: true,
        pid: child.pid ?? null,
        logPath: promotion.logPath,
      });
    };

    if (promotion !== null && promotion.afterMs > 0) {
      try {
        mkdirSync(dirname(promotion.logPath), { recursive: true });
      } catch {
        // The write stream reports its own failure; the command still runs.
      }
      promoteTimer = setTimeout(promote, promotion.afterMs);
      promoteTimer.unref?.();
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (log) {
        log.write(text);
        return;
      }
      if (stdout.length < 256_000) stdout += text;
      onOutputDelta?.(text);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (log) {
        log.write(text);
        return;
      }
      if (stderr.length < 256_000) stderr += text;
      onOutputDelta?.(text);
    });

    child.on("error", (err) => {
      spawnError = `Failed to start ${command}: ${err.message}`;
      finish(1);
    });
    child.on("close", (code) => {
      finish(code);
      // Flush whatever the backgrounded child wrote last.
      log?.end();
    });
  });
}

export interface BbCliRunResult {
  stdout: string;
  stderr: string;
}

type BbCliRunner = (args: string[], timeoutMs: number) => Promise<BbCliRunResult>;

/** How to launch the bb CLI so an argv array reaches it intact. */
export interface BbCommand {
  file: string;
  /** Arguments that go before the CLI arguments, e.g. the ESM entry for node. */
  argv: string[];
}

function isFile(path: string): boolean {
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

/**
 * Turns a discovered bb executable into an argv-safe launch command. Windows
 * ships `bb` as an extensionless ESM entry plus a `bb.cmd` wrapper that just
 * runs `node <entry> %*`; spawning either one through a shell would rewrite the
 * arguments (quotes, spaces, `&`), so both are re-launched as `node <entry>`
 * with `shell: false`.
 */
function bbCommandFor(path: string): BbCommand {
  const ext = extname(path).toLowerCase();
  if (ext === ".cmd" || ext === ".bat") {
    let source = "";
    try {
      source = readFileSync(path, "utf8");
    } catch {
      return { file: path, argv: [] };
    }
    const referenced = /node\s+"?([^"\r\n]+)"?/i.exec(source)?.[1]?.trim();
    if (referenced === undefined || referenced.length === 0) {
      // Without a script reference this wrapper can only run through cmd.exe.
      return { file: path, argv: [] };
    }
    // `%~dp0` is the wrapper's own directory and carries its trailing separator.
    const script = referenced.startsWith("%~dp0")
      ? join(dirname(path), referenced.slice("%~dp0".length))
      : referenced;
    return { file: process.execPath, argv: [script] };
  }
  if (ext === "" || ext === ".js" || ext === ".mjs") {
    // bb's entry point is an ESM script with a shebang; Windows cannot exec it.
    return { file: process.execPath, argv: [path] };
  }
  return { file: path, argv: [] };
}

/** The first `bb` on PATH, as `where.exe` reports it (Windows only). */
function findBbOnWindowsPath(): string | null {
  try {
    const res = spawnSync("where.exe", ["bb"], {
      encoding: "utf8",
      timeout: BB_WHERE_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const found = (res.stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && isFile(line));
    return found ?? null;
  } catch {
    return null;
  }
}

/** Memoised launch command: resolution costs a `where.exe` on Windows. */
let bbCommand: BbCommand | null = null;

/** Test-only hook: forget the memoised launch command. */
export function resetBbCommandCacheForTests(): void {
  bbCommand = null;
}

/** An explicit override, then the Windows PATH lookup, then plain `bb`. */
function resolveBbCommand(): BbCommand {
  if (bbCommand !== null) return bbCommand;
  bbCommand = detectBbCommand();
  return bbCommand;
}

function detectBbCommand(): BbCommand {
  for (const raw of [process.env.BB_CCAPI_BB_BIN, process.env.BB_CLI]) {
    const path = raw?.trim();
    if (path !== undefined && path.length > 0 && isFile(path)) return bbCommandFor(path);
  }
  if (process.platform === "win32") {
    const found = findBbOnWindowsPath();
    if (found !== null) return bbCommandFor(found);
  }
  return { file: "bb", argv: [] };
}

/**
 * Runs bb as an argv array (never through a shell) and collects its output. The
 * exit code is not surfaced on purpose: bb can fail an assertion after a clean
 * run and still exit non-zero, so every caller reads the payload instead.
 */
const defaultBbCliRunner: BbCliRunner = (args, timeoutMs) =>
  new Promise<BbCliRunResult>((settle) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      settle({ stdout, stderr });
    };
    let child: ChildProcess;
    try {
      const cmd = resolveBbCommand();
      child = spawn(cmd.file, [...cmd.argv, ...args], {
        env: process.env,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // Report as "no output": the caller turns that into its fallback.
      settle({ stdout: "", stderr: "" });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      finish();
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 256_000) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 256_000) stderr += chunk.toString("utf8");
    });
    child.on("error", () => finish());
    child.on("close", () => {
      clearTimeout(timer);
      finish();
    });
  });

let bbCliRunner: BbCliRunner = defaultBbCliRunner;
/** Set only by the test hook, so a fake CLI can stand in for a POSIX host. */
let bbCliRunnerOverridden = false;
/** Cached so a turn pays for the capability check at most once per process. */
let terminalJobProbe: Promise<boolean> | null = null;
let terminalProbe: Promise<boolean> | null = null;

/** Test-only hook: route the terminal-job CLI calls through `fn`. */
export function setBbCliRunnerForTests(fn: BbCliRunner): void {
  bbCliRunner = fn;
  bbCliRunnerOverridden = true;
  terminalJobProbe = null;
  terminalProbe = null;
}

/** Test-only hook: forget the cached probe and restore the real CLI runner. */
export function resetBbCliProbeForTests(): void {
  bbCliRunner = defaultBbCliRunner;
  bbCliRunnerOverridden = false;
  terminalJobProbe = null;
  terminalProbe = null;
}

/**
 * Test-only hook: run the real CLI runner, the one bb calls, without installing
 * a fake. Exposed so a test can prove the launch command keeps an argv array
 * intact all the way to a process.
 */
export function runBbCliForTests(args: string[], timeoutMs = 10_000): Promise<BbCliRunResult> {
  return defaultBbCliRunner(args, timeoutMs);
}

/** Asks the CLI once whether it has `terminal-job run`; failures read as no. */
function probeTerminalJob(): Promise<boolean> {
  if (terminalJobProbe === null) {
    terminalJobProbe = (async () => {
      try {
        const res = await bbCliRunner(["terminal-job", "--help"], BB_TERMINAL_JOB_PROBE_MS);
        // Help text lands on stdout; accept stderr too, in case a version splits it.
        return `${res.stdout}\n${res.stderr}`.includes("terminal-job run");
      } catch {
        // No CLI, a timeout, or a runner that threw: treat as unsupported.
        return false;
      }
    })();
  }
  return terminalJobProbe;
}

/**
 * Whether this host can hand a command to `bb terminal-job`. Windows is out
 * without asking: the plugin refuses win32 targets and a POSIX artifact root,
 * so a probe there can only waste five seconds.
 */
export async function bbSupportsTerminalJob(): Promise<boolean> {
  if (process.platform === "win32") return false;
  return probeTerminalJob();
}

/**
 * What `bash` asks before choosing a job target. Outside Windows that is simply
 * the CLI probe. On Windows it stays no too, unless a test installed its own
 * runner: that runner stands in for a host where terminal-job does exist, and
 * the job paths would otherwise be unreachable off POSIX.
 */
async function terminalJobAvailable(): Promise<boolean> {
  if (process.platform !== "win32") return bbSupportsTerminalJob();
  return bbCliRunnerOverridden ? probeTerminalJob() : false;
}

/**
 * Asks the CLI once whether it can create terminal sessions. Unlike terminal-job
 * this is not platform-gated: `bb terminal` works on Windows too, which is the
 * whole point of the terminal target.
 */
function probeBbTerminal(): Promise<boolean> {
  if (terminalProbe === null) {
    terminalProbe = (async () => {
      try {
        const res = await bbCliRunner(["terminal", "--help"], BB_TERMINAL_PROBE_MS);
        const help = `${res.stdout}\n${res.stderr}`;
        // bb lists it as `create|start [options] [command...]` under Commands;
        // accept the spelled-out form some help layouts use as well.
        return help.includes("terminal create") || /(^|\n)\s*(?:create|start)\b/.test(help);
      } catch {
        // No CLI, a timeout, or a runner that threw: treat as unsupported.
        return false;
      }
    })();
  }
  return terminalProbe;
}

/**
 * What `bash` asks before choosing a terminal target. A test runner's answer is
 * the one that counts: the hooks above clear the cache, so a fake CLI stands in
 * for a host with (or without) terminal sessions.
 */
async function terminalAvailable(): Promise<boolean> {
  return probeBbTerminal();
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function pickNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

/**
 * bb can print warnings around its `--json` payload (and exits non-zero after a
 * clean run), so read the widest `{...}` block and treat a parse failure as "no
 * id" rather than an error: the raw text still tells the model what happened.
 */
function extractJsonObject(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return asRecord(JSON.parse(raw.slice(start, end + 1)) as unknown);
  } catch {
    return null;
  }
}

/** A single-quoted POSIX argument; an embedded quote closes and reopens it. */
function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** `bash: ` plus the first 60 characters of the command, reduced to safe glyphs. */
function terminalJobTitle(command: string): string {
  const head = command.slice(0, BB_TERMINAL_JOB_TITLE_CHARS).replace(/[\r\n]+/g, " ");
  const cleaned = head.replace(/[^A-Za-z0-9 .:_\/\\-]/g, "-").trim();
  return cleaned.length > 0 ? `bash: ${cleaned}` : "bash";
}

function terminalJobArtifactRoot(): string {
  const storage = process.env.BB_THREAD_STORAGE;
  return storage !== undefined && storage.trim().length > 0
    ? join(storage.trim(), "terminal-jobs")
    : join(tmpdir(), BB_TERMINAL_JOB_FALLBACK_DIR);
}

interface TerminalJobStart {
  output: string;
  isError: boolean;
  title: string;
  durationMs: number;
}

/**
 * Hand the command to `bb terminal-job run` so bb owns it from the start: the
 * output goes to the thread's artifact root and bb posts a completion message to
 * the thread when the job exits. Only the `--json` payload decides success — a
 * missing job id is a degraded start, not a failed call.
 */
async function startTerminalJob(command: string, cwd: string, ctx: ToolRunContext): Promise<TerminalJobStart> {
  const t0 = Date.now();
  const title = terminalJobTitle(command);
  const artifactRoot = terminalJobArtifactRoot();
  try {
    mkdirSync(artifactRoot, { recursive: true });
  } catch {
    // The CLI creates its own tree; a failure here only costs the fallback root.
  }

  let stdout = "";
  let stderr = "";
  let cliError = "";
  try {
    const res = await bbCliRunner(
      [
        "terminal-job",
        "run",
        "--title",
        title,
        "--thread",
        ctx.threadId,
        "--notify-thread",
        ctx.threadId,
        "--artifact-root",
        artifactRoot,
        "--json",
        "--",
        "/bin/bash",
        "-lc",
        `cd ${shellSingleQuote(cwd)} && ${command}`,
      ],
      BB_TERMINAL_JOB_RUN_MS,
    );
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err) {
    cliError = err instanceof Error ? err.message : String(err);
  }
  const durationMs = Date.now() - t0;

  if (cliError !== "") {
    return { output: `Failed to start a bb terminal job: ${cliError}`, isError: true, title, durationMs };
  }

  const parsed = extractJsonObject(stdout);
  const jobRecord = asRecord(parsed?.job);
  const terminalRecord = asRecord(parsed?.terminal);
  const jobId = pickNonEmptyString(parsed?.jobId, jobRecord?.id, parsed?.id);
  const terminalId = pickNonEmptyString(parsed?.terminalId, terminalRecord?.id, parsed?.terminal);
  const logPath = pickNonEmptyString(parsed?.logPath, parsed?.log) ?? artifactRoot;

  if (jobId === null) {
    const raw = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n") || "(no output)";
    return {
      output: `bb did not report a job id; raw output:\n${truncateText(raw, 2000)}`,
      isError: false,
      title,
      durationMs,
    };
  }

  const terminal = terminalId ?? "unknown";
  const lines = [
    "Started as a tracked bb terminal job. The command keeps running after this tool returns, and bb posts a completion message to this thread when it exits.",
    `title=${title}`,
    `job=${jobId}`,
    `terminal=${terminal}`,
    `log=${logPath}`,
    "",
    `inspect: bb terminal-job show ${jobId} --json`,
    `output:  bb terminal output ${terminal} --plain --tail-bytes 4000`,
    `stop:    bb terminal stop ${terminal}`,
  ];
  return { output: lines.join("\n"), isError: false, title, durationMs };
}

/** A single-quoted PowerShell literal; an embedded quote is doubled. */
function powershellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Writes the command to a script file and returns the one line the shell has to
 * run. The command text never travels through an argv list or a shell command
 * line: the terminal gets a path, and the file holds the command verbatim.
 */
function writeBackgroundScript(command: string, cwd: string): { script: string; kickoff: string } {
  const win = process.platform === "win32";
  const dir = join(tmpdir(), BB_TERMINAL_SCRIPT_DIR);
  mkdirSync(dir, { recursive: true });
  const script = join(dir, `${Date.now()}-${randomBytes(3).toString("hex")}.${win ? "ps1" : "sh"}`);
  const body = win
    ? `Set-Location -LiteralPath ${powershellSingleQuote(cwd)}\n${command}\n`
    : `cd ${shellSingleQuote(cwd)}\n${command}\n`;
  writeFileSync(script, body, "utf8");
  // This string is interpreted by the terminal's shell, so the quotes belong here.
  const kickoff = win
    ? `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${script}"`
    : `/bin/bash "${script}"`;
  return { script, kickoff };
}

/** Removes a script nothing will ever run; a temp file is not worth failing on. */
function removeBackgroundScript(script: string): void {
  if (script === "") return;
  try {
    rmSync(script, { force: true });
  } catch {
    // Best effort: the OS cleans the temp directory eventually.
  }
}

interface TerminalStart {
  output: string;
  isError: boolean;
  durationMs: number;
}

/**
 * Start the command in a bb terminal session: bb owns the shell from the moment
 * it exists, so it outlives this turn and shows up in the thread's terminals.
 * The terminal is created empty on purpose — `bb terminal create -- <cmd>`
 * mangles arguments on Windows — and the script path is typed into it instead.
 * Only a terminal that could not be created fails the call; a send that fails is
 * reported with the ids so the caller can still attach or stop it.
 */
async function startBbTerminal(command: string, cwd: string, ctx: ToolRunContext): Promise<TerminalStart> {
  const t0 = Date.now();
  const title = terminalJobTitle(command);
  let script = "";
  let kickoff = "";
  try {
    const prepared = writeBackgroundScript(command, cwd);
    script = prepared.script;
    kickoff = prepared.kickoff;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { output: `Failed to write the background script: ${reason}`, isError: true, durationMs: Date.now() - t0 };
  }

  let stdout = "";
  let stderr = "";
  let cliError = "";
  try {
    const res = await bbCliRunner(
      ["terminal", "create", "--title", title, "--thread", ctx.threadId, "--json"],
      BB_TERMINAL_CREATE_MS,
    );
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err) {
    cliError = err instanceof Error ? err.message : String(err);
  }

  if (cliError !== "") {
    removeBackgroundScript(script);
    return { output: `Failed to start a bb terminal session: ${cliError}`, isError: true, durationMs: Date.now() - t0 };
  }

  const created = extractJsonObject(stdout);
  const terminalId = pickNonEmptyString(created?.id, asRecord(created?.terminal)?.id, created?.terminalId);
  if (terminalId === null) {
    removeBackgroundScript(script);
    const raw = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n") || "(no output)";
    return {
      output: `bb did not report a terminal id; raw output:\n${truncateText(raw, 2000)}`,
      isError: true,
      durationMs: Date.now() - t0,
    };
  }

  let sendError = "";
  try {
    const sent = await bbCliRunner(
      ["terminal", "send", terminalId, "--text", kickoff, "--enter", "--json"],
      BB_TERMINAL_SEND_MS,
    );
    const parsedSend = extractJsonObject(sent.stdout);
    if (parsedSend?.ok === false) {
      sendError =
        pickNonEmptyString(asRecord(parsedSend.error)?.message, sent.stderr.trim()) ?? "unknown error";
    }
  } catch (err) {
    sendError = err instanceof Error ? err.message : String(err);
  }
  if (sendError !== "") {
    return {
      output: [
        `bb terminal ${terminalId} was created, but the command could not be sent: ${sendError}`,
        `terminal=${terminalId}`,
        `script=${script}`,
        "",
        `stop it with:  bb terminal stop ${terminalId}`,
      ].join("\n"),
      isError: false,
      durationMs: Date.now() - t0,
    };
  }

  await new Promise<void>((settleWait) => {
    const timer = setTimeout(settleWait, BB_TERMINAL_READY_MS);
    timer.unref?.();
  });

  let initial = "";
  try {
    const read = await bbCliRunner(
      ["terminal", "output", terminalId, "--plain", "--tail-bytes", String(BB_TERMINAL_INITIAL_OUTPUT_BYTES)],
      BB_TERMINAL_OUTPUT_MS,
    );
    initial = read.stdout.trim();
  } catch {
    // The session is running either way; the model can read the output itself.
  }

  const lines = [
    "Started in a bb terminal session. bb owns it: it survives this turn, shows up in the thread's terminals, and can be stopped from BB.",
    `terminal=${terminalId}`,
    "",
    `read the output with: bb terminal output ${terminalId} --plain --tail-bytes 4000`,
    `stop it with:         bb terminal stop ${terminalId}`,
    "",
    "Output so far:",
    initial.length > 0 ? truncateText(initial, BB_TERMINAL_INITIAL_OUTPUT_CHARS) : "(no output yet)",
  ];
  return { output: lines.join("\n"), isError: false, durationMs: Date.now() - t0 };
}

/**
 * Start a command detached, with stdout and stderr going straight to a log file,
 * so it survives this call (and the turn) without holding a pipe open.
 */
async function startBackgroundShell(
  command: string,
  cwd: string,
  logPath: string,
): Promise<{ pid: number | null; spawnError: string }> {
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, "a");
  const shellExe = process.platform === "win32" ? "powershell.exe" : "/bin/bash";
  const shellArgs = process.platform === "win32" ? ["-NoProfile", "-Command", command] : ["-lc", command];
  let spawnError = "";
  const child: ChildProcess = (() => {
    try {
      return spawn(shellExe, shellArgs, {
        cwd,
        env: process.env,
        windowsHide: true,
        detached: true,
        stdio: ["ignore", fd, fd],
      });
    } finally {
      // The child holds its own copy of the descriptor.
      closeSync(fd);
    }
  })();
  child.on("error", (err) => {
    spawnError = `Failed to start ${shellExe}: ${err.message}`;
  });
  child.unref();
  // A spawn failure (missing shell, bad cwd) is reported on a later tick, so give
  // it a moment rather than claiming a pid that never ran.
  await new Promise<void>((resolveWait) => {
    const timer = setTimeout(resolveWait, 200);
    timer.unref?.();
  });
  return { pid: child.pid ?? null, spawnError };
}

async function execGrep(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolExecutionOutcome> {
  const pattern = asString(args.pattern);
  if (!pattern) {
    return {
      output: "Missing required parameter: pattern",
      isError: true,
      readOnly: true,
      uiItem: { type: "search", mode: "content", query: "" },
    };
  }
  const target = resolveTargetPath(ctx.cwd, asString(args.path) ?? ".");
  const globFilter = asString(args.glob);
  const regex = asBoolean(args.regex) === true;
  const caseSensitive = asBoolean(args.case_sensitive) !== false;
  const filesOnly = asBoolean(args.files_only) === true;
  const maxResults = Math.max(1, Math.min(200, Math.floor(asNumber(args.max_results) ?? 60)));

  let targetIsFile: boolean;
  try {
    targetIsFile = statSync(target).isFile();
  } catch {
    return {
      output: `Path does not exist: ${target}`,
      isError: true,
      readOnly: true,
      uiItem: { type: "search", mode: "content", query: pattern, path: target },
    };
  }

  // Compile the pattern up front: ripping through the fallback with a broken
  // expression used to throw out of the tool and fail the whole turn.
  let matcher: RegExp;
  try {
    matcher = regex
      ? new RegExp(pattern, caseSensitive ? "" : "i")
      : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "" : "i");
  } catch (err) {
    return {
      output: `Invalid regular expression ${JSON.stringify(pattern)}: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
      readOnly: true,
      uiItem: { type: "search", mode: "content", query: pattern, path: target },
    };
  }

  const rgArgs = ["--no-heading", "--color=never"];
  if (filesOnly) rgArgs.push("--files-with-matches");
  else rgArgs.push("--line-number");
  if (!regex) rgArgs.push("--fixed-strings");
  if (!caseSensitive) rgArgs.push("--ignore-case");
  if (globFilter) rgArgs.push("--glob", globFilter);
  // `-e` keeps a pattern that starts with a dash from being read as a flag.
  rgArgs.push("-m", String(maxResults), "-e", pattern, target);

  const uiItem: DeltaItemShape = {
    type: "search",
    mode: filesOnly ? "path" : "content",
    query: pattern,
    path: target,
  };

  try {
    const res = await runSubprocess("rg", rgArgs, ctx.cwd, 20_000, ctx.signal);
    // A spawn failure (rg not installed) used to look like "no matches"; fall through instead.
    if (!res.spawnError && (res.code === 0 || res.code === 1)) {
      const lines = res.output ? res.output.split(/\r?\n/).slice(0, maxResults) : [];
      return {
        output: lines.length > 0 ? truncateText(lines.join("\n"), MAX_READ_BYTES) : "(no matches)",
        isError: false,
        readOnly: true,
        uiItem,
      };
    }
  } catch {
    // Fall through to pure Node grep when rg is unavailable.
  }

  const globRe = globFilter ? globToRegExp(globFilter) : null;
  const files = targetIsFile ? [target] : collectFiles(target);
  const out: string[] = [];

  for (const file of files) {
    if (out.length >= maxResults) break;
    const rel = relative(ctx.cwd, file).replaceAll("\\", "/");
    if (globRe && !globRe.test(rel) && !globRe.test(file.split(/[\\/]/).pop() ?? "")) continue;
    let txt: string;
    try {
      txt = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const fileLines = txt.split(/\r?\n/);
    for (let i = 0; i < fileLines.length; i += 1) {
      if (matcher.test(fileLines[i]!)) {
        out.push(filesOnly ? rel : `${rel}:${i + 1}:${fileLines[i]}`);
        if (filesOnly || out.length >= maxResults) break;
      }
    }
  }

  return {
    output: out.length > 0 ? truncateText(out.join("\n"), MAX_READ_BYTES) : "(no matches)",
    isError: false,
    readOnly: true,
    uiItem,
  };
}

async function execGlob(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolExecutionOutcome> {
  // An empty pattern reads as "everything" rather than "nothing".
  const pattern = asString(args.pattern)?.trim() || "*";
  const root = resolveTargetPath(ctx.cwd, asString(args.path) ?? ".");
  const maxResults = Math.max(1, Math.min(500, Math.floor(asNumber(args.max_results) ?? 150)));
  const re = globToRegExp(pattern);
  const files = collectFiles(root);
  const matched: string[] = [];
  for (const f of files) {
    const rel = relative(root, f).replaceAll("\\", "/");
    if (re.test(rel)) {
      matched.push(rel);
      if (matched.length >= maxResults) break;
    }
  }
  return {
    output: matched.length > 0 ? matched.join("\n") : "(no files matched)",
    isError: false,
    readOnly: true,
    uiItem: { type: "search", mode: "path", query: pattern, path: root },
  };
}

async function execBash(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolExecutionOutcome> {
  const command = asString(args.command);
  if (!command) {
    return {
      output: "Missing required parameter: command",
      isError: true,
      readOnly: false,
      uiItem: { type: "command", command: "", cwd: ctx.cwd },
    };
  }
  const runCwd = resolveTargetPath(ctx.cwd, asString(args.cwd) ?? ".");
  const permErr = await escalateWrite(ctx, runCwd, { grantRoot: runCwd, command });
  if (permErr) {
    return {
      output: permErr,
      isError: true,
      readOnly: false,
      uiItem: { type: "command", command, cwd: runCwd, exitCode: 1 },
    };
  }
  const timeoutMs = Math.max(1000, Math.min(600_000, Math.floor(asNumber(args.timeout_ms) ?? DEFAULT_BASH_TIMEOUT_MS)));
  const shellExe = process.platform === "win32" ? "powershell.exe" : "/bin/bash";
  const shellArgs = process.platform === "win32" ? ["-NoProfile", "-Command", command] : ["-lc", command];
  const logPath = join(tmpdir(), "bb-ccapi-bg", `${Date.now()}-${randomBytes(3).toString("hex")}.log`);
  const readHint = (logFile: string, prefix = "Read the log with: "): string =>
    `${prefix} Get-Content "${logFile}" -Tail 50   (Windows) / tail -n 50 "${logFile}" (Unix)`;

  const t0 = Date.now();

  // The capability checks cost a bb spawn each, so only ask when the answer can
  // change the outcome: an omission or `false` never runs a job, and `true` only
  // needs the terminal answer when a job is out of reach.
  const jobAvailable =
    args.background === true || args.background === "job" ? await terminalJobAvailable() : false;
  const terminalNeeded =
    args.background === "terminal" || (args.background === true && !jobAvailable);
  const resolution = resolveBackgroundTarget({
    requested: args.background,
    platform: process.platform,
    jobAvailable,
    terminalAvailable: terminalNeeded ? await terminalAvailable() : false,
  });
  if ("error" in resolution) {
    return {
      output: resolution.error,
      isError: true,
      readOnly: false,
      uiItem: { type: "command", command, cwd: runCwd, exitCode: 1 },
    };
  }

  if (resolution.target === "job") {
    const started = await startTerminalJob(command, runCwd, ctx);
    return {
      output: started.output,
      isError: started.isError,
      readOnly: false,
      uiItem: {
        type: "command",
        command,
        cwd: runCwd,
        exitCode: started.isError ? 1 : 0,
        durationMs: started.durationMs,
        aggregatedOutput: started.output,
      },
    };
  }

  if (resolution.target === "terminal") {
    const started = await startBbTerminal(command, runCwd, ctx);
    return {
      output: started.output,
      isError: started.isError,
      readOnly: false,
      uiItem: {
        type: "command",
        command,
        cwd: runCwd,
        exitCode: started.isError ? 1 : 0,
        durationMs: started.durationMs,
        aggregatedOutput: started.output,
      },
    };
  }

  if (resolution.target === "detached") {
    const started = await startBackgroundShell(command, runCwd, logPath);
    const durationMs = Date.now() - t0;
    const pid = started.pid === null ? "unknown" : String(started.pid);
    const text = [
      "Started in the background. It keeps running after this tool returns.",
      `pid=${pid}`,
      `log=${logPath}`,
      "",
      readHint(logPath),
      `Stop it with:      taskkill /PID ${pid} /T /F          (Windows) / kill ${pid}              (Unix)`,
    ].join("\n");
    return {
      output: started.spawnError ? `${started.spawnError}\n${text}` : text,
      // A shell that never started is a failed call, not a running job.
      isError: started.spawnError.length > 0,
      readOnly: false,
      uiItem: {
        type: "command",
        command,
        cwd: runCwd,
        exitCode: started.spawnError.length > 0 ? 1 : 0,
        durationMs,
        aggregatedOutput: text,
      },
    };
  }

  // A command that outlives the grace period is detached instead of blocking the
  // turn: this is what lets a dev server start and still answer the tool call.
  const promoteAfterMs = resolveAutoBackgroundMs(ctx.autoBackgroundMs);
  const res = await runBashSubprocess(
    shellExe,
    shellArgs,
    runCwd,
    timeoutMs,
    ctx.signal,
    ctx.onOutputDelta,
    promoteAfterMs > 0 ? { afterMs: promoteAfterMs, logPath } : null,
  );
  const durationMs = Date.now() - t0;

  if (res.promoted) {
    const pid = res.pid === null ? "unknown" : String(res.pid);
    const log = res.logPath ?? logPath;
    const seconds = Number((promoteAfterMs / 1000).toFixed(1));
    const lines = [
      `[Still running after ${seconds}s — moved to the background]`,
      `pid=${pid}`,
      `log=${log}`,
    ];
    if (res.output) lines.push("", "Output so far:", truncateText(res.output, MAX_CMD_OUTPUT_CHARS));
    lines.push("", readHint(log, "Read more with:"));
    const text = lines.join("\n");
    return {
      output: text,
      isError: false,
      readOnly: false,
      uiItem: {
        type: "command",
        command,
        cwd: runCwd,
        exitCode: 0,
        durationMs,
        aggregatedOutput: text,
      },
    };
  }

  const exitCode = res.code ?? (res.timedOut || res.aborted || res.spawnError ? 1 : 0);
  const body = res.timedOut
    ? `[Timed out after ${timeoutMs}ms]\n${res.output}`
    : res.aborted
      ? `[Aborted]\n${res.output}`
      : res.output || `(exited with code ${exitCode})`;
  const truncated = truncateText(body, MAX_CMD_OUTPUT_CHARS);

  return {
    output: `Exit code: ${exitCode}\n${truncated}`,
    isError: exitCode !== 0,
    readOnly: false,
    uiItem: {
      type: "command",
      command,
      cwd: runCwd,
      exitCode,
      durationMs,
      aggregatedOutput: truncated,
    },
  };
}

function renderMcpSchema(schema: Record<string, unknown>, maxChars: number): string {
  let text: string;
  try {
    text = JSON.stringify(schema);
  } catch {
    text = "{}";
  }
  return truncateText(text, maxChars);
}

/** Collapse whitespace and clip, so a server blurb stays on one line. */
function oneLine(text: string | undefined, maxChars: number): string {
  if (!text) return "";
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}

/**
 * Tool catalogues range from 5 entries to a few hundred, so the detail per
 * tool shrinks as the catalogue grows instead of blowing the output budget.
 */
function mcpListTier(toolCount: number): { description: number; schema: number; limit: number } {
  if (toolCount > 40) return { description: 120, schema: 0, limit: 60 };
  if (toolCount > 12) return { description: 160, schema: 600, limit: 120 };
  return { description: 400, schema: 2_000, limit: 200 };
}

async function execMcpList(
  args: Record<string, unknown>,
  ctx: ToolRunContext,
): Promise<ToolExecutionOutcome> {
  const t0 = Date.now();
  const only = asString(args.server);
  const loaded = mcpManager.load(ctx.cwd);
  const specs = new Map(loaded.servers.map((server) => [server.name, server]));
  const names = only ? [only] : loaded.servers.map((server) => server.name);
  const lines: string[] = [];

  if (loaded.sources.length > 0) lines.push(`Hub files: ${loaded.sources.join(", ")}`);
  if (names.length === 0) {
    const skipped = loaded.skipped.map((server) => `${server.name} (${server.reason})`).join(", ");
    return {
      output: skipped
        ? `No usable MCP servers. Skipped: ${skipped}`
        : "No MCP servers are configured. Add one to ~/.bb/mcp.json or <project>/.bb/mcp.json.",
      isError: true,
      readOnly: true,
      uiItem: { type: "tool", tool: "mcp_list", args, error: "no servers" },
    };
  }

  let failures = 0;
  for (const name of names) {
    const result = await mcpManager.listTools(name, ctx.cwd);
    if (result.error) {
      failures += 1;
      lines.push(`\n${name}: ERROR ${result.error}`);
      continue;
    }

    // Description sources, best first: hub file blurb, server instructions, nothing.
    const blurb = oneLine(specs.get(name)?.description ?? result.serverInfo?.instructions, 200);
    const version = result.serverInfo?.version ? ` v${result.serverInfo.version}` : "";
    lines.push(`\n${name}${version} (${result.tools.length} tools)${blurb ? ` — ${blurb}` : ""}`);

    const tier = mcpListTier(result.tools.length);
    for (const tool of result.tools.slice(0, tier.limit)) {
      const description = oneLine(tool.description, tier.description);
      const marker = tool.readOnly === true ? " [read-only]" : tool.destructive === true ? " [destructive]" : "";
      lines.push(`- ${tool.name}${marker}${description ? `: ${description}` : ""}`);
      if (tier.schema > 0) lines.push(`  input: ${renderMcpSchema(tool.inputSchema, tier.schema)}`);
    }
    const hidden = result.tools.length - Math.min(result.tools.length, tier.limit);
    if (hidden > 0) lines.push(`- (+${hidden} more tools)`);
  }
  if (loaded.skipped.length > 0) {
    lines.push(`\nSkipped: ${loaded.skipped.map((server) => `${server.name} (${server.reason})`).join(", ")}`);
  }

  const output = truncateText(lines.join("\n").trim(), MAX_CMD_OUTPUT_CHARS);
  return {
    output,
    isError: failures === names.length,
    readOnly: true,
    uiItem: {
      type: "tool",
      tool: "mcp_list",
      args,
      durationMs: Date.now() - t0,
      result: output,
    },
  };
}

async function execMcpCall(
  args: Record<string, unknown>,
  ctx: ToolRunContext,
): Promise<ToolExecutionOutcome> {
  const server = asString(args.server);
  const tool = asString(args.tool);
  if (!server || !tool) {
    return {
      output: "Missing required parameter: server and tool",
      isError: true,
      readOnly: false,
      uiItem: { type: "tool", tool: "mcp_call", args, error: "missing parameter" },
    };
  }
  const rawArgs = args.arguments ?? args.args ?? {};
  const callArgs =
    typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};

  const t0 = Date.now();
  const result = await mcpManager.callTool(server, tool, callArgs, ctx.cwd);
  const durationMs = Date.now() - t0;
  const output = truncateText(result.text === "" ? "(no output)" : result.text, MAX_CMD_OUTPUT_CHARS);
  // Only trust an advertised annotation; a server that sends none stays unknown.
  const readOnly = mcpManager.readOnlyHint(server, tool, ctx.cwd) === true;

  return {
    output,
    isError: result.isError,
    readOnly,
    uiItem: {
      type: "tool",
      tool: "mcp_call",
      args: { server, tool, arguments: callArgs },
      durationMs,
      ...(result.isError ? { error: output } : { result: output }),
    },
  };
}

export async function executeToolCall(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolRunContext,
): Promise<ToolExecutionOutcome> {
  if (ctx.disallowedTools.has(name)) {
    return {
      output: `Tool "${name}" is disallowed in this thread.`,
      isError: true,
      readOnly: true,
      uiItem: { type: "tool", tool: name, args, error: "disallowed" },
    };
  }

  switch (name) {
    case "read_file":
      return execReadFile(args, ctx);
    case "write_file":
      return execWriteFile(args, ctx);
    case "edit_file":
      return execEditFile(args, ctx);
    case "grep":
      return execGrep(args, ctx);
    case "glob":
      return execGlob(args, ctx);
    case "bash":
      return execBash(args, ctx);
    case "mcp_list":
      return execMcpList(args, ctx);
    case "mcp_call":
      return execMcpCall(args, ctx);
    default: {
      const dynamic = ctx.dynamicTools.find((d) => d.name === name);
      if (!dynamic) {
        return {
          output: `Unknown tool "${name}".`,
          isError: true,
          readOnly: true,
          uiItem: { type: "tool", tool: name, args, error: "unknown tool" },
        };
      }
      const t0 = Date.now();
      const res = await ctx.toolCallTracker.forwardToolCall({
        toolName: name,
        arguments: args,
        providerThreadId: ctx.providerThreadId,
        threadId: ctx.threadId,
        scope: ctx,
      });
      return {
        output: res.content,
        isError: res.isError === true,
        readOnly: false,
        uiItem: {
          type: "tool",
          tool: name,
          args,
          durationMs: Date.now() - t0,
          ...(res.isError ? { error: res.content } : { result: res.content }),
        },
      };
    }
  }
}
