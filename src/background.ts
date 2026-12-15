import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  LOCAL_BASH_TASK_TYPE,
  type DeltaBackgroundTaskShape,
  type DeltaPresentation,
  type ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";
import { describeError, logWarn } from "./log.js";
import { threadChildEnv } from "./thread-env.js";
import type { BbCliRunResult, ToolRunContext } from "./tools.js";

/**
 * One place for commands that outlive the turn.
 *
 * Everything `bash` puts in the background — an explicit `background: true` and
 * a command a turn had to stop waiting for — lands in this registry, opens a
 * first-class `backgroundTask` item in the thread, and is settled from a single
 * watcher. A task is normally a bb terminal session, which BB owns, shows, and
 * can stop; a host without a working `bb terminal` falls back to a detached
 * process with the same bookkeeping.
 *
 * The exit code is read from a marker line the wrapper script prints last. A
 * terminal session stays alive after its command finishes, so the marker is the
 * only exact signal that the command itself is done.
 */

export type BackgroundMechanism = "terminal" | "detached";

export interface BackgroundTask {
  /** `bg_` plus 10 characters; also the `providerItemId` of the thread item. */
  id: string;
  threadId: string;
  mechanism: BackgroundMechanism;
  /** The command as the model wrote it. */
  command: string;
  /** One line, at most 80 characters: the item's title and its note header. */
  description: string;
  cwd: string;
  startedAt: number;
  /**
   * The wrapper that prints the exit marker and runs the command. Empty for a
   * promoted command: that one was started as a plain foreground process and is
   * followed through its pid instead.
   */
  scriptPath: string;
  /** Where output accumulates: the terminal mirror, or the child's own stdout. */
  logPath: string;
  terminalId?: string;
  pid?: number;
  exitCode?: number | null;
}

export interface StartResult {
  task: BackgroundTask;
  /** The tool result text, identical in shape for every mechanism. */
  text: string;
}

/** A task that has ended, waiting to be reported at the next turn's start. */
export interface SettledBackgroundTask {
  id: string;
  description: string;
  /** null when the mechanism cannot report one (a detached process that died). */
  exitCode: number | null;
  taskStatus: "completed" | "failed" | "killed" | "stopped";
  startedAt: number;
  endedAt: number;
  outputTail: string;
}

export type EmitDeltas = (threadId: string, deltas: ThreadDelta[]) => void;

interface WatcherCursor {
  /** Next terminal chunk to read. */
  seq: number;
  /** Byte offset already consumed from the log file. */
  offset: number;
  /** Set once the shell has echoed the command line typed into the terminal. */
  echoSeen: boolean;
  /** Text held back while that echo is still arriving. */
  pending: string;
}

function newCursor(): WatcherCursor {
  return { seq: 0, offset: 0, echoSeen: false, pending: "" };
}

const WATCH_INTERVAL_MS = 1_500;
const LOG_ROTATE_BYTES = 256 * 1024;
const LOG_KEEP_BYTES = 128 * 1024;
const SUMMARY_CHARS = 1_000;
const NOTE_OUTPUT_CHARS = 800;
/** This rides in as a user message, so it says where it came from. */
const NOTE_HEADER = "[bb] background task report";
const DESCRIPTION_MAX_CHARS = 80;
const TASK_ID_CHARS = 10;
const TASK_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const SCRIPT_DIR = "bb-ccapi-bg";
const STATE_FILE = "background-tasks.json";
const STATE_VERSION = 1;
const BACKGROUND_MODE_ENV = "BB_CCAPI_BACKGROUND_MODE";
const TERMINAL_PROBE_MS = 5_000;
const TERMINAL_CREATE_MS = 20_000;
const TERMINAL_SEND_MS = 20_000;
const TERMINAL_OUTPUT_MS = 15_000;
const TERMINAL_STOP_MS = 15_000;
/** A shell that cannot be started reports it on a later tick, so wait for it. */
const SPAWN_SETTLE_MS = 200;
const MARKER_PREFIX = "__ccapi_exit=";
const MARKER_PATTERN = /__ccapi_exit=(-?\d+)/g;
/** How much terminal output to hold while waiting for the kickoff echo. */
const KICKOFF_ECHO_MAX_HOLD = 8_192;
/** CSI / OSC escapes: a terminal mirror is full of them and they must not reach the note. */
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

let emitDeltas: EmitDeltas | null = null;
let stateDir: string | null = null;
let terminalProbe: Promise<boolean> | null = null;

/** Tasks this process is running right now. */
const liveTasks = new Map<string, BackgroundTask>();
/**
 * Records read from the state file that belong to another thread while a
 * thread-scoped reconcile runs: they stay on disk untouched.
 */
const adoptedTasks = new Map<string, BackgroundTask>();
const cursors = new Map<string, WatcherCursor>();
const scanners = new Map<string, ReturnType<typeof createExitMarkerScanner>>();
/** Tasks with a stop in flight: the watcher must not settle them first. */
const stopping = new Set<string>();
/** Finished tasks per thread, drained into the next turn's context. */
const settled = new Map<string, SettledBackgroundTask[]>();
let watchTimer: ReturnType<typeof setInterval> | null = null;
let polling = false;

/** Test-only seams: no real processes, no real clocks. */
export interface BackgroundTestHooks {
  spawn?: (args: {
    scriptPath: string;
    logPath: string;
    cwd: string;
    platform: NodeJS.Platform;
  }) => { pid: number | null; spawnError: string };
  kill?: (pid: number, platform: NodeJS.Platform) => void;
  isAlive?: (pid: number) => boolean;
}
let hooks: BackgroundTestHooks = {};

function newTaskId(): string {
  const bytes = randomBytes(TASK_ID_CHARS);
  let suffix = "";
  for (let i = 0; i < TASK_ID_CHARS; i += 1) {
    suffix += TASK_ID_ALPHABET[bytes[i]! % TASK_ID_ALPHABET.length];
  }
  return `bg_${suffix}`;
}

/** A single line naming the command, clipped so an item title stays readable. */
export function describeCommand(command: string): string {
  const flat = command.replace(/\s+/g, " ").trim();
  if (flat.length === 0) return "bash";
  return flat.length <= DESCRIPTION_MAX_CHARS
    ? flat
    : `${flat.slice(0, DESCRIPTION_MAX_CHARS - 1)}…`;
}

function scriptRoot(): string {
  return join(tmpdir(), SCRIPT_DIR);
}

function dataRoot(): string {
  return stateDir ?? join(scriptRoot(), "state");
}

function statePath(): string {
  return join(dataRoot(), STATE_FILE);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

/**
 * bb can print warnings around its `--json` payload, so read the widest
 * `{...}` block and treat a parse failure as "no payload".
 */
function readJsonPayload(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return asRecord(JSON.parse(raw.slice(start, end + 1)) as unknown);
  } catch {
    return null;
  }
}

function rawOutput(res: BbCliRunResult): string {
  return [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n") || "(no output)";
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

/** Strip terminal escapes so a mirrored log reads like text in the note. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "").replace(/\r\n/g, "\n");
}

/**
 * The exit code the wrapper script printed, if it has arrived. The last marker
 * wins: a redrawn prompt can repeat one.
 */
export function findExitMarker(text: string): number | null {
  let exitCode: number | null = null;
  for (const match of text.matchAll(MARKER_PATTERN)) exitCode = Number(match[1]);
  return exitCode;
}

/**
 * A marker can be split across two reads (a terminal chunk boundary, a file
 * read boundary), so scanning keeps the tail of everything seen so far.
 */
export function createExitMarkerScanner(): {
  push: (chunk: string) => number | null;
  readonly exitCode: number | null;
} {
  let tail = "";
  let exitCode: number | null = null;
  return {
    push(chunk: string): number | null {
      const text = tail + chunk;
      const found = findExitMarker(text);
      if (found !== null) exitCode = found;
      // Enough overlap to re-scan a marker that straddles the two reads.
      tail = text.slice(Math.max(0, text.length - (MARKER_PREFIX.length + 16)));
      return exitCode;
    },
    get exitCode(): number | null {
      return exitCode;
    },
  };
}

/** A single-quoted PowerShell literal; an embedded quote is doubled. */
function powershellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** A single-quoted POSIX literal; an embedded quote closes and reopens it. */
function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The wrapper a background task runs: change into the workspace, run the
 * command verbatim, then print the exit marker. The command text never travels
 * through an argv list or a shell command line — the shell is handed a path.
 */
export function buildBackgroundScript(args: {
  platform: NodeJS.Platform;
  command: string;
  cwd: string;
}): { extension: "ps1" | "sh"; body: string } {
  if (args.platform === "win32") {
    return {
      extension: "ps1",
      body: [
        `Set-Location -LiteralPath ${powershellSingleQuote(args.cwd)}`,
        args.command,
        "$cc = if ($LASTEXITCODE -ne $null) { $LASTEXITCODE } else { 0 }",
        `Write-Output "${MARKER_PREFIX}$cc"`,
        "",
      ].join("\n"),
    };
  }
  return {
    extension: "sh",
    body: [
      `cd ${shellSingleQuote(args.cwd)}`,
      args.command,
      `echo "${MARKER_PREFIX}$?"`,
      "",
    ].join("\n"),
  };
}

/** The one line a shell has to run for the wrapper, quoted for that shell. */
function kickoffFor(scriptPath: string, platform: NodeJS.Platform): string {
  return platform === "win32"
    ? `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`
    : `/bin/bash "${scriptPath}"`;
}

function shellFor(scriptPath: string, platform: NodeJS.Platform): { file: string; args: string[] } {
  return platform === "win32"
    ? { file: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath] }
    : { file: "/bin/bash", args: [scriptPath] };
}

/** How the model reads the output of a task bb is not holding a terminal for. */
function readHint(logPath: string): string {
  return process.platform === "win32"
    ? `read the output: Get-Content "${logPath}" -Tail 50`
    : `read the output: tail -n 50 "${logPath}"`;
}

function removeScript(scriptPath: string): void {
  if (scriptPath === "") return;
  try {
    rmSync(scriptPath, { force: true });
  } catch {
    // A temp file nothing will run: not worth failing a turn over.
  }
}

function appendToLog(logPath: string, text: string): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, text, "utf8");
    if (statSync(logPath).size > LOG_ROTATE_BYTES) rotateLog(logPath);
  } catch (error) {
    logWarn(`background task log ${logPath} could not be written: ${describeError(error)}`);
  }
}

/** Keep the newest half of an oversized log: only the tail is ever reported. */
function rotateLog(logPath: string): void {
  try {
    const size = statSync(logPath).size;
    const buffer = Buffer.alloc(LOG_KEEP_BYTES);
    const fd = openSync(logPath, "r");
    try {
      readSync(fd, buffer, 0, LOG_KEEP_BYTES, Math.max(0, size - LOG_KEEP_BYTES));
    } finally {
      closeSync(fd);
    }
    writeFileSync(logPath, buffer.toString("utf8"), "utf8");
  } catch {
    // Rotation is housekeeping; a big log is still a usable log.
  }
}

/** Read what is new in a log since `offset`; a shrunk file restarts at zero. */
function readLogDelta(logPath: string, offset: number): { text: string; offset: number } {
  try {
    const size = statSync(logPath).size;
    if (size <= offset) return { text: "", offset: Math.min(offset, size) };
    const length = size - offset;
    const buffer = Buffer.alloc(length);
    const fd = openSync(logPath, "r");
    try {
      readSync(fd, buffer, 0, length, offset);
    } finally {
      closeSync(fd);
    }
    return { text: buffer.toString("utf8"), offset: size };
  } catch {
    return { text: "", offset };
  }
}

/** The newest `maxBytes` of a log, for a summary or a note. */
function readLogTail(logPath: string, maxBytes: number): string {
  try {
    const size = statSync(logPath).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length === 0) return "";
    const buffer = Buffer.alloc(length);
    const fd = openSync(logPath, "r");
    try {
      readSync(fd, buffer, 0, length, start);
    } finally {
      closeSync(fd);
    }
    return buffer.toString("utf8");
  } catch {
    return "";
  }
}

function isBackgroundTask(value: unknown): value is BackgroundTask {
  const record = asRecord(value);
  if (record === null) return false;
  return (
    typeof record.id === "string" &&
    typeof record.threadId === "string" &&
    typeof record.command === "string" &&
    typeof record.description === "string" &&
    typeof record.cwd === "string" &&
    typeof record.startedAt === "number" &&
    typeof record.scriptPath === "string" &&
    typeof record.logPath === "string" &&
    (record.mechanism === "terminal" || record.mechanism === "detached")
  );
}

/** Tasks recorded on disk, including any this process does not own. */
export function readPersistedBackgroundTasks(): BackgroundTask[] {
  try {
    const parsed = JSON.parse(readFileSync(statePath(), "utf8")) as { tasks?: unknown };
    if (!Array.isArray(parsed.tasks)) return [];
    return parsed.tasks.filter(isBackgroundTask);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      logWarn(`ignoring unreadable background task state: ${describeError(error)}`);
    }
    return [];
  }
}

/**
 * Write the registry through a temp file and rename it into place, so a reader
 * never sees a half-written record.
 */
function persist(): void {
  const target = statePath();
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(target), { recursive: true });
    const tasks = [...liveTasks.values(), ...adoptedTasks.values()];
    writeFileSync(tmp, JSON.stringify({ version: STATE_VERSION, tasks }), {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmp, target);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort temp cleanup; the original failure is what matters.
    }
    logWarn(`failed to persist background tasks: ${describeError(error)}`);
  }
}

/** The tasks this process is running, for tests and diagnostics. */
export function listBackgroundTasks(): BackgroundTask[] {
  return [...liveTasks.values()];
}

/**
 * Hand the registry the bridge's emit function. Called once by the host; a
 * registry with no emit (a tool test, a bare import) still starts tasks, it just
 * has no thread item to open.
 */
export function initBackground(options: { emit: EmitDeltas; dataDir?: string }): void {
  emitDeltas = options.emit;
  const dir = options.dataDir?.trim();
  if (dir !== undefined && dir.length > 0) stateDir = dir;
}

/** Test-only: forget everything this process holds, as a restart would. */
export function resetBackgroundForTests(): void {
  if (watchTimer !== null) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  liveTasks.clear();
  adoptedTasks.clear();
  cursors.clear();
  scanners.clear();
  stopping.clear();
  settled.clear();
  hooks = {};
  terminalProbe = null;
  polling = false;
}

/** Test-only: swap out process bookkeeping the watcher and stop paths touch. */
export function setBackgroundHooksForTests(next: BackgroundTestHooks | null): void {
  hooks = next ?? {};
}

/** Test-only: forget the cached `bb terminal` probe answer. */
export function resetBackgroundProbeForTests(): void {
  terminalProbe = null;
}

/**
 * The bb CLI as an argv array. Loaded lazily because tools.ts imports this
 * module: a static import back would be a cycle, and the runner has to stay the
 * one tools.ts exposes (and the test hook replaces).
 */
async function callBbCli(
  args: string[],
  timeoutMs: number,
  threadId: string | null = null,
): Promise<BbCliRunResult> {
  const { runBbCli } = await import("./tools.js");
  return runBbCli(args, timeoutMs, threadId);
}

/** Asks the CLI once whether it can create terminal sessions. */
function bbTerminalAvailable(): Promise<boolean> {
  terminalProbe ??= (async () => {
    try {
      const res = await callBbCli(["terminal", "--help"], TERMINAL_PROBE_MS);
      const help = `${res.stdout}\n${res.stderr}`;
      // bb lists it as `create|start [options] [command...]` under Commands;
      // accept the spelled-out form some help layouts use as well.
      return help.includes("terminal create") || /(^|\n)\s*(?:create|start)\b/.test(help);
    } catch {
      // No CLI, a timeout, or a runner that threw: treat as unsupported.
      return false;
    }
  })();
  return terminalProbe;
}

/**
 * Which mechanism this host gets. `BB_CCAPI_BACKGROUND_MODE` pins one for
 * debugging; otherwise a bb terminal session if the CLI has one, and a detached
 * process when it does not.
 */
export async function resolveMechanism(): Promise<BackgroundMechanism> {
  const forced = process.env[BACKGROUND_MODE_ENV]?.trim();
  if (forced === "terminal" || forced === "detached") return forced;
  return (await bbTerminalAvailable()) ? "terminal" : "detached";
}

function presentationFor(task: BackgroundTask): DeltaPresentation {
  return {
    label: { pending: "Running in background", completed: "Ran in background" },
    icon: { glyph: "Terminal" },
    title: task.description,
  };
}

function backgroundItem(
  task: BackgroundTask,
  state: {
    status: DeltaBackgroundTaskShape["status"];
    taskStatus: DeltaBackgroundTaskShape["taskStatus"];
    summary?: string;
  },
): DeltaBackgroundTaskShape {
  return {
    type: "backgroundTask",
    familyId: task.id,
    taskType: LOCAL_BASH_TASK_TYPE,
    description: task.description,
    status: state.status,
    taskStatus: state.taskStatus,
    skipTranscript: false,
    foreground: false,
    stoppable: true,
    // Only a terminal has output BB itself can point at; a detached log is a
    // plain file on this host.
    ...(task.terminalId !== undefined ? { outputFile: task.logPath } : {}),
    ...(state.summary !== undefined && state.summary.length > 0 ? { summary: state.summary } : {}),
  };
}

/** The item that makes the task visible, and stoppable, in the thread. */
export function openTaskDelta(task: BackgroundTask): ThreadDelta {
  return {
    kind: "item.open",
    attach: "currentOrLast",
    key: { providerItemId: task.id },
    item: backgroundItem(task, { status: "pending", taskStatus: "running" }),
    presentation: presentationFor(task),
  };
}

function closeTaskDelta(
  task: BackgroundTask,
  state: {
    status: DeltaBackgroundTaskShape["status"];
    taskStatus: DeltaBackgroundTaskShape["taskStatus"];
    summary?: string;
  },
): ThreadDelta {
  return {
    kind: "item.close",
    key: { providerItemId: task.id },
    status: state.status,
    item: backgroundItem(task, state),
    presentation: presentationFor(task),
  };
}

/**
 * A running snapshot right after the open. BB turns this into
 * `item/backgroundTask/progress`, thread-scoped, which keeps the task's view
 * live even though the open itself arrived inside a turn.
 */
export function progressTaskDelta(task: BackgroundTask): ThreadDelta {
  return {
    kind: "item.progress",
    key: { providerItemId: task.id },
    snapshot: backgroundItem(task, { status: "pending", taskStatus: "running" }),
    flush: true,
  };
}

function emitFor(threadId: string, deltas: ThreadDelta[]): void {
  if (emitDeltas === null) return;
  try {
    emitDeltas(threadId, deltas);
  } catch (error) {
    logWarn(`background task delta for ${threadId} could not be sent: ${describeError(error)}`);
  }
}

/** The tool result text: the same shape whichever mechanism is behind it. */
export function startText(task: BackgroundTask): string {
  const lines = [
    `Started background task ${task.id} (bb tracks it; it keeps running after this turn).`,
    `task=${task.id}`,
    `description=${task.description}`,
  ];
  lines.push(
    task.terminalId !== undefined
      ? `read the output: bb terminal output ${task.terminalId} --plain --tail-bytes 2000`
      : readHint(task.logPath),
  );
  lines.push("You will be told when it exits; do not poll it.");
  return lines.join("\n");
}

async function createTerminal(task: BackgroundTask): Promise<string> {
  const res = await callBbCli(
    ["terminal", "create", "--title", task.description, "--thread", task.threadId, "--json"],
    TERMINAL_CREATE_MS,
    task.threadId,
  );
  const parsed = readJsonPayload(res.stdout);
  const terminalId = pickString(parsed?.id, asRecord(parsed?.terminal)?.id, parsed?.terminalId);
  if (terminalId === null) {
    throw new Error(`bb did not report a terminal id; raw output:\n${truncate(rawOutput(res), 2000)}`);
  }
  return terminalId;
}

async function sendToTerminal(terminalId: string, text: string, threadId: string | null): Promise<void> {
  const res = await callBbCli(
    ["terminal", "send", terminalId, "--text", text, "--enter", "--json"],
    TERMINAL_SEND_MS,
    threadId,
  );
  const parsed = readJsonPayload(res.stdout);
  if (parsed !== null && parsed.ok === false) {
    const message = pickString(asRecord(parsed.error)?.message, res.stderr.trim()) ?? "unknown error";
    throw new Error(`bb terminal ${terminalId} could not be sent the command: ${message}`);
  }
}

async function stopTerminal(terminalId: string, threadId: string | null): Promise<void> {
  try {
    await callBbCli(["terminal", "stop", terminalId, "--json"], TERMINAL_STOP_MS, threadId);
  } catch (error) {
    // The session may already be gone; there is nothing left to clean up.
    logWarn(`bb terminal ${terminalId} could not be stopped: ${describeError(error)}`);
  }
}

function isProcessAlive(pid: number): boolean {
  if (hooks.isAlive !== undefined) return hooks.isAlive(pid);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function spawnDetached(task: BackgroundTask): Promise<{ pid: number | null; spawnError: string }> {
  if (hooks.spawn !== undefined) {
    return hooks.spawn({
      scriptPath: task.scriptPath,
      logPath: task.logPath,
      cwd: task.cwd,
      platform: process.platform,
    });
  }
  mkdirSync(dirname(task.logPath), { recursive: true });
  const { file, args } = shellFor(task.scriptPath, process.platform);
  const fd = openSync(task.logPath, "a");
  let child: ChildProcess;
  try {
    child = spawn(file, args, {
      cwd: task.cwd,
      env: threadChildEnv(task.threadId),
      windowsHide: true,
      // Its own process group: stopping the task kills the tree, not one shell.
      detached: true,
      stdio: ["ignore", fd, fd],
    });
  } catch (error) {
    closeSync(fd);
    return { pid: null, spawnError: `Failed to start ${file}: ${describeError(error)}` };
  } finally {
    // The child holds its own copy of the descriptor.
    try {
      closeSync(fd);
    } catch {
      // Already closed by the failure path.
    }
  }
  let spawnError = "";
  child.on("error", (error) => {
    spawnError = `Failed to start ${file}: ${error.message}`;
  });
  child.unref();
  // A spawn failure (missing shell, bad cwd) is reported on a later tick.
  await new Promise<void>((settle) => {
    const timer = setTimeout(settle, SPAWN_SETTLE_MS);
    timer.unref?.();
  });
  return { pid: child.pid ?? null, spawnError };
}

function killProcessTree(pid: number): void {
  if (hooks.kill !== undefined) {
    hooks.kill(pid, process.platform);
    return;
  }
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    // The child leads its own process group, so the group is the tree.
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

/**
 * Start a command in the background and open its thread item. Throws when the
 * task could not be started at all — the caller turns that into a tool error.
 */
export async function startBackgroundTask(args: {
  command: string;
  cwd: string;
  ctx: Pick<ToolRunContext, "threadId">;
  mechanism?: BackgroundMechanism;
}): Promise<StartResult> {
  const mechanism = args.mechanism ?? (await resolveMechanism());
  const id = newTaskId();
  const description = describeCommand(args.command);
  const script = buildBackgroundScript({ platform: process.platform, command: args.command, cwd: args.cwd });
  const scriptPath = join(scriptRoot(), `${id}.${script.extension}`);
  const logPath = join(scriptRoot(), `${id}.log`);
  mkdirSync(scriptRoot(), { recursive: true });
  writeFileSync(scriptPath, script.body, "utf8");

  const task: BackgroundTask = {
    id,
    threadId: args.ctx.threadId,
    mechanism,
    command: args.command,
    description,
    cwd: args.cwd,
    startedAt: Date.now(),
    scriptPath,
    logPath,
  };

  if (mechanism === "terminal") {
    try {
      task.terminalId = await createTerminal(task);
      await sendToTerminal(task.terminalId, kickoffFor(scriptPath, process.platform), task.threadId);
    } catch (error) {
      // Nothing is running, and a half-made terminal must not be left behind.
      if (task.terminalId !== undefined) await stopTerminal(task.terminalId, task.threadId);
      removeScript(scriptPath);
      throw error;
    }
  } else {
    const started = await spawnDetached(task);
    if (started.spawnError !== "") {
      removeScript(scriptPath);
      throw new Error(started.spawnError);
    }
    if (started.pid !== null) task.pid = started.pid;
  }

  cursors.set(task.id, newCursor());
  liveTasks.set(task.id, task);
  persist();
  ensureWatcher();
  emitFor(task.threadId, [openTaskDelta(task), progressTaskDelta(task)]);
  return { task, text: startText(task) };
}

/**
 * Adopt a command the turn stopped waiting for. The pid is the only signal
 * available: that child was never wrapped in a script, so there is no marker to
 * look for. Returns null when there is no pid to follow.
 */
export function registerPromotedTask(args: {
  pid: number | null;
  logPath: string;
  command: string;
  cwd: string;
  threadId: string;
  startedAt?: number;
}): BackgroundTask | null {
  if (args.pid === null) return null;
  const task: BackgroundTask = {
    id: newTaskId(),
    threadId: args.threadId,
    mechanism: "detached",
    command: args.command,
    description: describeCommand(args.command),
    cwd: args.cwd,
    startedAt: args.startedAt ?? Date.now(),
    scriptPath: "",
    logPath: args.logPath,
    pid: args.pid,
  };
  cursors.set(task.id, newCursor());
  liveTasks.set(task.id, task);
  persist();
  ensureWatcher();
  emitFor(task.threadId, [openTaskDelta(task), progressTaskDelta(task)]);
  return task;
}

function ensureWatcher(): void {
  if (watchTimer !== null || liveTasks.size === 0) return;
  watchTimer = setInterval(() => {
    void pollBackgroundTasks();
  }, WATCH_INTERVAL_MS);
  watchTimer.unref?.();
}

function stopWatcher(): void {
  if (watchTimer === null) return;
  clearInterval(watchTimer);
  watchTimer = null;
}

interface TerminalRead {
  chunks: Buffer[];
  nextSeq: number;
  status: string | null;
  exitCode: number | null;
  /** The session is gone: no amount of polling will settle it. */
  gone: boolean;
}

async function readTerminalOutput(
  terminalId: string,
  sinceSeq: number,
  threadId: string | null,
): Promise<TerminalRead | null> {
  const res = await callBbCli(
    ["terminal", "output", terminalId, "--json", "--since-seq", String(sinceSeq)],
    TERMINAL_OUTPUT_MS,
    threadId,
  );
  const parsed = readJsonPayload(res.stdout);
  if (parsed === null) return null;
  const status = pickString(parsed.status);
  const exitCode = typeof parsed.exitCode === "number" ? parsed.exitCode : null;
  if (parsed.ok === false) {
    return { chunks: [], nextSeq: sinceSeq, status, exitCode, gone: true };
  }
  const rawChunks = Array.isArray(parsed.chunks) ? parsed.chunks : [];
  const chunks: Buffer[] = [];
  for (const chunk of rawChunks) {
    const data = asRecord(chunk)?.dataBase64;
    if (typeof data === "string" && data.length > 0) chunks.push(Buffer.from(data, "base64"));
  }
  const nextSeq =
    typeof parsed.nextSeq === "number" && Number.isFinite(parsed.nextSeq) ? parsed.nextSeq : sinceSeq;
  return { chunks, nextSeq, status, exitCode, gone: false };
}

/** One watcher pass over every live task. Exported so a test can tick it. */
export async function pollBackgroundTasks(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    for (const task of [...liveTasks.values()]) {
      if (stopping.has(task.id)) continue;
      try {
        await pollTask(task);
      } catch (error) {
        logWarn(`background task ${task.id} could not be polled: ${describeError(error)}`);
      }
    }
  } finally {
    polling = false;
  }
  if (liveTasks.size === 0) stopWatcher();
}

async function pollTask(task: BackgroundTask): Promise<void> {
  const cursor = cursors.get(task.id) ?? newCursor();

  if (task.mechanism === "terminal") {
    if (task.terminalId === undefined) return;
    const read = await readTerminalOutput(task.terminalId, cursor.seq, task.threadId);
    if (read === null) return;
    if (read.gone) {
      await settleTask(task, { kind: "interrupted" });
      return;
    }
    cursor.seq = read.nextSeq;
    cursors.set(task.id, cursor);
    if (read.chunks.length > 0) {
      const fresh = stripAnsi(Buffer.concat(read.chunks).toString("utf8"));
      // Detection reads everything: the marker is the settle signal.
      const exitCode = scannerFor(task.id).push(fresh);
      // The mirror skips the shell's echo of the line typed into it, and stops
      // at the marker: everything else is prompt redraw noise.
      let mirror = skipKickoffEcho(cursor, fresh, task.scriptPath);
      if (exitCode !== null) {
        const at = mirror.indexOf(MARKER_PREFIX);
        if (at !== -1) mirror = mirror.slice(0, at);
      }
      if (mirror.length > 0) appendToLog(task.logPath, mirror);
      if (exitCode !== null) {
        await settleTask(task, { kind: "exit", exitCode });
        return;
      }
    }
    // The marker can be dropped with the scrollback; a session that reported it
    // exited is settled all the same.
    if (read.status === "exited") await settleTask(task, { kind: "exit", exitCode: read.exitCode });
    return;
  }

  const delta = readLogDelta(task.logPath, cursor.offset);
  cursor.offset = delta.offset;
  cursors.set(task.id, cursor);
  if (delta.text.length > 0) {
    const exitCode = scannerFor(task.id).push(stripAnsi(delta.text));
    if (exitCode !== null) {
      await settleTask(task, { kind: "exit", exitCode });
      return;
    }
  }
  // A detached child has no terminal to ask, so its pid is the liveness check.
  if (task.pid !== undefined && !isProcessAlive(task.pid)) {
    await settleTask(task, { kind: "exit", exitCode: null });
  }
}

function scannerFor(taskId: string): ReturnType<typeof createExitMarkerScanner> {
  let scanner = scanners.get(taskId);
  if (scanner === undefined) {
    scanner = createExitMarkerScanner();
    scanners.set(taskId, scanner);
  }
  return scanner;
}

/**
 * Drop the terminal's echo of the kickoff line, keeping only what the command
 * itself printed. An interactive shell echoes the line as it is typed — in
 * pieces, redrawn by the line editor — so the echo is held back until the
 * script path at its end has arrived, and everything before that is discarded.
 */
export function skipKickoffEcho(
  state: { echoSeen: boolean; pending: string },
  text: string,
  scriptPath: string,
): string {
  if (state.echoSeen) return text;
  state.pending += text;
  const name = basename(scriptPath);
  const at = name.length > 0 ? state.pending.lastIndexOf(`${name}"`) : -1;
  if (at === -1) {
    // A shell that never echoes the line, or a scrollback that lost it: holding
    // the output back forever would lose it, so give up and keep it.
    if (state.pending.length <= KICKOFF_ECHO_MAX_HOLD) return "";
    state.echoSeen = true;
    const rest = state.pending;
    state.pending = "";
    return rest;
  }
  state.echoSeen = true;
  const rest = state.pending.slice(at + name.length + 1);
  state.pending = "";
  return rest;
}

export type SettleReason =
  | { kind: "exit"; exitCode: number | null }
  | { kind: "stopped" }
  | { kind: "interrupted" };

/**
 * What a settle means for the thread item. A stop is an `interrupted` item with
 * a `killed` task, exactly as BB's own background tasks report it.
 */
export interface SettleStatuses {
  status: "completed" | "failed" | "interrupted";
  taskStatus: "completed" | "failed" | "killed" | "stopped";
}

export function settleStatuses(reason: SettleReason): SettleStatuses {
  if (reason.kind === "stopped") return { status: "interrupted", taskStatus: "killed" };
  if (reason.kind === "interrupted") return { status: "interrupted", taskStatus: "stopped" };
  return reason.exitCode === 0 || reason.exitCode === null
    ? { status: "completed", taskStatus: "completed" }
    : { status: "failed", taskStatus: "failed" };
}

async function settleTask(
  task: BackgroundTask,
  reason: SettleReason,
  options: { stopTerminalFirst?: boolean } = {},
): Promise<void> {
  // The watcher and a stop can race; the first settle wins.
  if (!liveTasks.has(task.id)) return;
  liveTasks.delete(task.id);
  cursors.delete(task.id);
  scanners.delete(task.id);
  if (options.stopTerminalFirst !== false && task.terminalId !== undefined) {
    await stopTerminal(task.terminalId, task.threadId);
  }
  const exitCode = reason.kind === "exit" ? reason.exitCode : null;
  task.exitCode = exitCode;
  const statuses = settleStatuses(reason);
  const summary = stripAnsi(readLogTail(task.logPath, SUMMARY_CHARS * 4)).trim().slice(-SUMMARY_CHARS);
  const endedAt = Date.now();
  emitFor(task.threadId, [closeTaskDelta(task, { ...statuses, summary })]);
  persist();
  settledFor(task.threadId).push({
    id: task.id,
    description: task.description,
    exitCode,
    taskStatus: statuses.taskStatus,
    startedAt: task.startedAt,
    endedAt,
    outputTail: summary.slice(-NOTE_OUTPUT_CHARS),
  });
  removeScript(task.scriptPath);
  if (liveTasks.size === 0) stopWatcher();
}

function settledFor(threadId: string): SettledBackgroundTask[] {
  let entries = settled.get(threadId);
  if (entries === undefined) {
    entries = [];
    settled.set(threadId, entries);
  }
  return entries;
}

/**
 * Stop one task of a thread from BB's stop button. Returns false for an id this
 * host does not run, which the bridge reports as "nothing to stop" rather than
 * an error.
 */
export async function stopBackgroundTask(threadId: string, id: string): Promise<boolean> {
  const task = liveTasks.get(id);
  if (task === undefined || task.threadId !== threadId) return false;
  stopping.add(id);
  try {
    if (task.mechanism === "terminal") {
      if (task.terminalId !== undefined) await stopTerminal(task.terminalId, task.threadId);
    } else if (task.pid !== undefined) {
      killProcessTree(task.pid);
    }
    await settleTask(task, { kind: "stopped" }, { stopTerminalFirst: false });
  } finally {
    stopping.delete(id);
  }
  return true;
}

/**
 * Close the records a previous host left behind: nothing can be running from a
 * process that is gone, so these become `interrupted` instead of staying
 * "running" forever. With `threadId`, only that thread's records are touched.
 */
export function reconcileOnStart(emit?: EmitDeltas, threadId?: string): number {
  const persisted = readPersistedBackgroundTasks();
  let closed = 0;
  for (const task of persisted) {
    if (liveTasks.has(task.id)) continue;
    if (threadId !== undefined && task.threadId !== threadId) {
      // Another thread's records survive: this reconcile is scoped to one thread.
      adoptedTasks.set(task.id, task);
      continue;
    }
    adoptedTasks.delete(task.id);
    const summary = stripAnsi(readLogTail(task.logPath, SUMMARY_CHARS * 4)).trim().slice(-SUMMARY_CHARS);
    const statuses = settleStatuses({ kind: "interrupted" });
    const endedAt = Date.now();
    try {
      (emit ?? emitDeltas)?.(task.threadId, [closeTaskDelta(task, { ...statuses, summary })]);
    } catch (error) {
      logWarn(`background task ${task.id} could not be closed: ${describeError(error)}`);
    }
    settledFor(task.threadId).push({
      id: task.id,
      description: task.description,
      exitCode: null,
      taskStatus: statuses.taskStatus,
      startedAt: task.startedAt,
      endedAt,
      outputTail: summary.slice(-NOTE_OUTPUT_CHARS),
    });
    removeScript(task.scriptPath);
    closed += 1;
  }
  if (closed > 0) persist();
  return closed;
}

/** The header lines of one note, worded by how the task ended. */
function noteHead(entry: SettledBackgroundTask, seconds: number): string {
  const base = `Background task ${entry.id} (${entry.description})`;
  if (entry.taskStatus === "killed") return `${base} was stopped after ${seconds}s.`;
  if (entry.taskStatus === "stopped") return `${base} was interrupted after ${seconds}s.`;
  if (entry.exitCode === null) return `${base} finished after ${seconds}s (exit code not reported).`;
  return `${base} finished with exit code ${entry.exitCode} after ${seconds}s.`;
}

/** One settled task as a short note the model can act on. */
export function settleNote(entry: SettledBackgroundTask): string {
  const seconds = Math.max(0, Math.round((entry.endedAt - entry.startedAt) / 1000));
  const tail = entry.outputTail.trim();
  const head = noteHead(entry, seconds);
  return tail.length > 0 ? `${head}\nLast output:\n${tail}` : head;
}

/**
 * Everything that finished since the last turn, as one message. The model gets
 * the exit code and the tail of the output without polling for it.
 */
export function drainSettledNotes(threadId: string): string | null {
  const entries = settled.get(threadId);
  if (entries === undefined || entries.length === 0) return null;
  settled.delete(threadId);
  const blocks = entries.map((entry) => settleNote(entry));
  const body =
    blocks.length === 1
      ? blocks[0]!
      : // Several tasks: a list, so each header stays attached to its own output.
        blocks
          .map((block) =>
            block
              .split("\n")
              .map((line, index) => (index === 0 ? `- ${line}` : `  ${line}`))
              .join("\n"),
          )
          .join("\n\n");
  return `${NOTE_HEADER}\n${body}`;
}
