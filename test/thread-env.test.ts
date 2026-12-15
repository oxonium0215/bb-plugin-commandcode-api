import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listBackgroundTasks, resetBackgroundForTests } from "../src/background.js";
import { THREAD_CONTEXT_KEYS, threadChildEnv } from "../src/thread-env.js";
import {
  executeToolCall,
  resetBbCliProbeForTests,
  resetBbCommandCacheForTests,
  runBbCliForTests,
  setBbCliRunnerForTests,
  type ToolRunContext,
} from "../src/tools.js";

const isWin = process.platform === "win32";

/** What a child reads back from its own environment. */
const ECHO_THREAD_ID = isWin ? "Write-Output $env:BB_THREAD_ID" : 'echo "$BB_THREAD_ID"';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "ccapi-thread-env-"));
}

function makeContext(cwd: string, threadId: string): ToolRunContext {
  return {
    cwd,
    permissionMode: "accept-edits",
    threadId,
    providerThreadId: `ccapi_${threadId}`,
    disallowedTools: new Set<string>(),
    dynamicTools: [],
    toolCallTracker: {} as ToolRunContext["toolCallTracker"],
    signal: new AbortController().signal,
  };
}

/** No test may leave a command behind. */
function killPid(pid: number): void {
  if (!Number.isFinite(pid) || pid <= 0) return;
  try {
    if (isWin) {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** Polls a log file until it holds `needle`, then returns everything read. */
async function waitForLog(logPath: string, needle: string, budgetMs = 15_000): Promise<string> {
  const deadline = Date.now() + budgetMs;
  let text = "";
  while (Date.now() < deadline) {
    if (existsSync(logPath)) text = readFileSync(logPath, "utf8");
    if (text.includes(needle)) return text;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 100);
      timer.unref?.();
    });
  }
  return text;
}

describe("threadChildEnv", () => {
  it("adds BB_THREAD_ID for a thread and nothing else", () => {
    expect(threadChildEnv("thr_x", {})).toEqual({ BB_THREAD_ID: "thr_x" });
  });

  it("adds nothing when there is no thread to inject", () => {
    for (const missing of [null, undefined, "", "   "]) {
      const env = threadChildEnv(missing, { PATH: "/bin" });
      expect("BB_THREAD_ID" in env).toBe(false);
      expect(env).toEqual({ PATH: "/bin" });
    }
  });

  it("keeps the BB values bb set itself", () => {
    const env = threadChildEnv("thr_new", {
      BB_CLI: "/usr/local/bin/bb",
      BB_PROJECT_ID: "prj_1",
      BB_THREAD_ID: "thr_stale",
      PATH: "/bin",
    });
    expect(env.BB_THREAD_ID).toBe("thr_new");
    expect(env.BB_CLI).toBe("/usr/local/bin/bb");
    expect(env.BB_PROJECT_ID).toBe("prj_1");
    expect(env.PATH).toBe("/bin");
  });

  it("leaves the environment it was handed untouched", () => {
    const base: NodeJS.ProcessEnv = { BB_PROJECT_ID: "prj_1" };
    const env = threadChildEnv("thr_x", base);
    expect(env).not.toBe(base);
    expect(base).toEqual({ BB_PROJECT_ID: "prj_1" });
    expect("BB_THREAD_ID" in base).toBe(false);
  });

  it("names the thread context keys bb documents", () => {
    expect([...THREAD_CONTEXT_KEYS]).toEqual([
      "BB_PROJECT_ID",
      "BB_THREAD_ID",
      "BB_ENVIRONMENT_ID",
      "BB_THREAD_TOKEN",
      "BB_THREAD_STORAGE",
    ]);
  });
});

describe("children of a thread", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    resetBackgroundForTests();
    resetBbCliProbeForTests();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("runs a bash command as the thread the tool call belongs to", async () => {
    const cwd = makeTempDir();
    tempDirs.push(cwd);
    const out = await executeToolCall(
      "bash",
      { command: ECHO_THREAD_ID, timeout_ms: 20_000 },
      makeContext(cwd, "thr_shell_env"),
    );
    expect(out.isError).toBe(false);
    expect(out.output).toContain("thr_shell_env");
  }, 30_000);

  it("keeps the thread id on a command that is moved to the background mid-call", async () => {
    const cwd = makeTempDir();
    tempDirs.push(cwd);
    const command = isWin
      ? `${ECHO_THREAD_ID}; Start-Sleep -Seconds 10`
      : `${ECHO_THREAD_ID}; sleep 10`;
    const out = await executeToolCall(
      "bash",
      { command, timeout_ms: 60_000 },
      { ...makeContext(cwd, "thr_promoted_env"), autoBackgroundMs: 600 },
    );
    expect(out.output).toContain("moved to the background");
    const pid = Number(/pid=(\d+)/.exec(out.output)?.[1] ?? NaN);
    const logPath = /log=(.+)/.exec(out.output)?.[1]?.trim() ?? "";
    try {
      expect(logPath).not.toBe("");
      // The child outlived the tool call and still answered with its thread.
      expect(await waitForLog(logPath, "thr_promoted_env")).toContain("thr_promoted_env");
    } finally {
      killPid(pid);
    }
  }, 40_000);

  it("registers an explicit background task under the calling thread", async () => {
    const cwd = makeTempDir();
    tempDirs.push(cwd);
    // No usable `bb terminal` here, so the task is a detached wrapper: its
    // environment is built from the thread recorded on the task below.
    setBbCliRunnerForTests(async () => ({ stdout: "", stderr: "" }));
    const out = await executeToolCall(
      "bash",
      { command: ECHO_THREAD_ID, background: true },
      makeContext(cwd, "thr_bg_env"),
    );
    expect(out.isError).toBe(false);
    const taskId = /task=(bg_[a-z0-9]+)/.exec(out.output)?.[1];
    expect(taskId).toBeTruthy();
    const task = listBackgroundTasks().find((entry) => entry.id === taskId);
    expect(task?.threadId).toBe("thr_bg_env");
    if (task?.pid !== undefined) killPid(task.pid);
  }, 30_000);

  it("makes the bb CLI calls run as the same thread", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const original = process.env.BB_CCAPI_BB_BIN;
    // An .mjs entry is launched as `node <path>`, which works on every platform.
    const script = join(dir, "fake-bb.mjs");
    writeFileSync(
      script,
      'console.log(JSON.stringify({ argv: process.argv.slice(2), thread: process.env.BB_THREAD_ID ?? null }));\n',
      "utf8",
    );
    try {
      process.env.BB_CCAPI_BB_BIN = script;
      resetBbCommandCacheForTests();
      const res = await runBbCliForTests(["thread", "show", "x"], 20_000, "thr_cli_env");
      expect(JSON.parse(res.stdout.trim())).toEqual({ argv: ["thread", "show", "x"], thread: "thr_cli_env" });
    } finally {
      if (original === undefined) delete process.env.BB_CCAPI_BB_BIN;
      else process.env.BB_CCAPI_BB_BIN = original;
      resetBbCommandCacheForTests();
    }
  }, 30_000);
});
