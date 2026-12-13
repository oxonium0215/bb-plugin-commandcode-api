import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  executeToolCall,
  resetBbCliProbeForTests,
  resetBbCommandCacheForTests,
  resolveAutoBackgroundMs,
  runBbCliForTests,
  setBbCliRunnerForTests,
  wantsBackgroundTask,
  type ToolRunContext,
} from "../src/tools.js";
import { listBackgroundTasks, resetBackgroundForTests, stopBackgroundTask } from "../src/background.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "ccapi-tools-"));
}

function makeContext(cwd: string, overrides: Partial<ToolRunContext> = {}): ToolRunContext {
  return {
    cwd,
    permissionMode: "accept-edits",
    threadId: "thr_tools",
    providerThreadId: "ccapi_tools",
    disallowedTools: new Set<string>(),
    dynamicTools: [],
    toolCallTracker: {} as ToolRunContext["toolCallTracker"],
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("read_file", () => {
  it("reports a missing file as a tool error instead of throwing", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall("read_file", { path: "nope.txt" }, makeContext(cwd));
    expect(out.isError).toBe(true);
    expect(out.output).toContain("Failed to read");
  });

  it("refuses a directory instead of throwing", async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, "sub"));
    const out = await executeToolCall("read_file", { path: "sub" }, makeContext(cwd));
    expect(out.isError).toBe(true);
  });

  it("numbers only the requested window", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), ["one", "two", "three", "four"].join("\n"), "utf8");
    const out = await executeToolCall("read_file", { path: "a.txt", start_line: 2, end_line: 3 }, makeContext(cwd));
    expect(out.isError).toBe(false);
    expect(out.output).toContain("Showing lines 2-3 of 4");
    expect(out.output).toContain("2: two");
    expect(out.output).toContain("3: three");
    expect(out.output).not.toContain("1: one");
  });

  it("says so when start_line is past EOF", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "only\n", "utf8");
    const out = await executeToolCall("read_file", { path: "a.txt", start_line: 9 }, makeContext(cwd));
    expect(out.output).toContain("past EOF");
  });

  it("flags an inverted window instead of printing an empty range", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), ["one", "two", "three"].join("\n"), "utf8");
    const out = await executeToolCall("read_file", { path: "a.txt", start_line: 3, end_line: 1 }, makeContext(cwd));
    expect(out.isError).toBe(true);
    expect(out.output).toContain("end_line");
  });
});

describe("write_file", () => {
  it("creates missing parent directories", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall(
      "write_file",
      { path: "deep/new/dir/x.txt", content: "hello" },
      makeContext(cwd),
    );
    expect(out.isError).toBe(false);
    expect(readFileSync(join(cwd, "deep", "new", "dir", "x.txt"), "utf8")).toBe("hello");
  });

  it("marks a replacement as update and carries the previous text", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "old", "utf8");
    const out = await executeToolCall("write_file", { path: "a.txt", content: "new" }, makeContext(cwd));
    expect(out.isError).toBe(false);
    const item = out.uiItem as { changes: Array<{ kind: string; oldText?: string }> };
    expect(item.changes[0]?.kind).toBe("update");
    expect(item.changes[0]?.oldText).toBe("old");
  });

  it("reports a write onto a directory as a tool error", async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, "adir"));
    const out = await executeToolCall("write_file", { path: "adir", content: "x" }, makeContext(cwd));
    expect(out.isError).toBe(true);
    expect(out.output).toContain("Failed to write");
  });

  it("rejects a missing path parameter", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall("write_file", { content: "x" }, makeContext(cwd));
    expect(out.isError).toBe(true);
    expect(out.output).toContain("path and content");
  });
});

describe("edit_file", () => {
  it("applies several hunks in order", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "a=1\nb=2\n", "utf8");
    const out = await executeToolCall(
      "edit_file",
      {
        path: "a.txt",
        edits: [
          { old_text: "a=1", new_text: "a=10" },
          { old_text: "b=2", new_text: "b=20" },
        ],
      },
      makeContext(cwd),
    );
    expect(out.isError).toBe(false);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a=10\nb=20\n");
  });

  it("refuses an ambiguous block and points at replace_all", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "x\nx\n", "utf8");
    const out = await executeToolCall("edit_file", { path: "a.txt", old_text: "x", new_text: "y" }, makeContext(cwd));
    expect(out.isError).toBe(true);
    expect(out.output).toContain("replace_all");
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("x\nx\n");
  });

  it("replaces every occurrence with replace_all", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "x x x", "utf8");
    const out = await executeToolCall(
      "edit_file",
      { path: "a.txt", old_text: "x", new_text: "y", replace_all: true },
      makeContext(cwd),
    );
    expect(out.isError).toBe(false);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("y y y");
  });

  it("leaves the file untouched when a later hunk misses", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "alpha\n", "utf8");
    const out = await executeToolCall(
      "edit_file",
      {
        path: "a.txt",
        edits: [
          { old_text: "alpha", new_text: "beta" },
          { old_text: "missing", new_text: "x" },
        ],
      },
      makeContext(cwd),
    );
    expect(out.isError).toBe(true);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("alpha\n");
  });

  it("handles an empty edits array without corrupting the file", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "keep\n", "utf8");
    const out = await executeToolCall("edit_file", { path: "a.txt", edits: [] }, makeContext(cwd));
    expect(out.isError).toBe(true);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("keep\n");
  });

  it("treats a missing file as a tool error", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall("edit_file", { path: "gone.txt", old_text: "a", new_text: "b" }, makeContext(cwd));
    expect(out.isError).toBe(true);
    expect(out.output).toContain("Failed to read");
  });
});

describe("grep", () => {
  it("finds a literal pattern and reports line numbers", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "first\nneedle here\n", "utf8");
    const out = await executeToolCall("grep", { pattern: "needle" }, makeContext(cwd));
    expect(out.isError).toBe(false);
    expect(out.output).toContain("a.txt:2:needle here");
  });

  it("reports no matches without failing", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "nothing\n", "utf8");
    const out = await executeToolCall("grep", { pattern: "absent-token" }, makeContext(cwd));
    expect(out.isError).toBe(false);
    expect(out.output).toBe("(no matches)");
  });

  it("returns a tool error for an invalid regular expression instead of throwing", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "text\n", "utf8");
    const out = await executeToolCall("grep", { pattern: "(", regex: true }, makeContext(cwd));
    expect(out.isError).toBe(true);
    expect(out.output).toMatch(/regular expression|regex/i);
  });

  it("handles a path that does not exist", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall("grep", { pattern: "x", path: "missing-dir" }, makeContext(cwd));
    expect(out.isError).toBe(true);
  });

  it("treats a leading-dash pattern as data, not as a flag", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "--flag is documented here\n", "utf8");
    const out = await executeToolCall("grep", { pattern: "--flag" }, makeContext(cwd));
    expect(out.isError).toBe(false);
    expect(out.output).toContain("--flag is documented here");
  });

  it("lists file names only when files_only is set", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "hit\n", "utf8");
    writeFileSync(join(cwd, "b.txt"), "miss\n", "utf8");
    const out = await executeToolCall("grep", { pattern: "hit", files_only: true }, makeContext(cwd));
    expect(out.isError).toBe(false);
    expect(out.output.trim().split(/\r?\n/)).toHaveLength(1);
    expect(out.output).toContain("a.txt");
    expect(out.output).not.toContain(":1:");
  });

  it("honours case_sensitive: false", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "Needle\n", "utf8");
    const insensitive = await executeToolCall("grep", { pattern: "needle", case_sensitive: false }, makeContext(cwd));
    const sensitive = await executeToolCall("grep", { pattern: "needle" }, makeContext(cwd));
    expect(insensitive.output).toContain("Needle");
    expect(sensitive.output).toBe("(no matches)");
  });

  it("still finds matches when ripgrep is not installed", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "first\nfallback needle\n", "utf8");
    const originalPath = process.env.PATH;
    process.env.PATH = makeTempDir();
    try {
      const out = await executeToolCall("grep", { pattern: "needle" }, makeContext(cwd));
      expect(out.isError).toBe(false);
      expect(out.output).toContain("a.txt:2:fallback needle");
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

describe("glob", () => {
  it("matches relative paths and skips node_modules", async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, "src"), { recursive: true });
    mkdirSync(join(cwd, "node_modules"), { recursive: true });
    writeFileSync(join(cwd, "src", "a.ts"), "", "utf8");
    writeFileSync(join(cwd, "node_modules", "b.ts"), "", "utf8");
    const out = await executeToolCall("glob", { pattern: "**/*.ts" }, makeContext(cwd));
    expect(out.output).toContain("src/a.ts");
    expect(out.output).not.toContain("node_modules");
  });

  it("treats an empty pattern as a match-all", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "a.txt"), "", "utf8");
    const out = await executeToolCall("glob", { pattern: "" }, makeContext(cwd));
    expect(out.output).toContain("a.txt");
  });

  it("handles a root that does not exist", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall("glob", { pattern: "*", path: "nope" }, makeContext(cwd));
    expect(out.isError).toBe(false);
    expect(out.output).toBe("(no files matched)");
  });

  it("caps the listing at max_results", async () => {
    const cwd = makeTempDir();
    for (let i = 0; i < 6; i += 1) writeFileSync(join(cwd, `f${i}.txt`), "", "utf8");
    const out = await executeToolCall("glob", { pattern: "*.txt", max_results: 3 }, makeContext(cwd));
    expect(out.output.trim().split(/\r?\n/)).toHaveLength(3);
  });
});

describe("bash", () => {
  const isWin = process.platform === "win32";
  /** A command that never exits on either platform. */
  const forever = isWin
    // PowerShell needs the call operator to run a quoted executable path.
    ? `& "${process.execPath}" -e 'setInterval(()=>{},500)'`
    : `"${process.execPath}" -e 'setInterval(()=>{},500)'`;

  /** No test may leave a detached child behind. */
  function killPid(pid: number | null): void {
    if (pid === null || !Number.isFinite(pid) || pid <= 0) return;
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

  function pidOf(output: string): number | null {
    const raw = /pid=(\d+)/.exec(output)?.[1];
    return raw === undefined ? null : Number(raw);
  }

  afterEach(() => {
    resetBackgroundForTests();
    resetBbCliProbeForTests();
  });

  it("reports a non-zero exit code with the command output", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall(
      "bash",
      { command: isWin ? "Write-Output boom; exit 3" : "echo boom; exit 3" },
      makeContext(cwd),
    );
    expect(out.isError).toBe(true);
    expect(out.output).toContain("Exit code: 3");
    expect(out.output).toContain("boom");
  });

  it("merges stderr into the output", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall(
      "bash",
      { command: isWin ? "[Console]::Error.WriteLine('bad'); exit 1" : "echo bad >&2; exit 1" },
      makeContext(cwd),
    );
    expect(out.output).toContain("bad");
  });

  it("says why it could not start when the working directory is missing", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall(
      "bash",
      { command: isWin ? "Write-Output hi" : "echo hi", cwd: "ghost-dir" },
      makeContext(cwd),
    );
    expect(out.isError).toBe(true);
    expect(out.output).toMatch(/ENOENT|no such file|Failed to start|not exist/i);
  });

  it("reports a timeout instead of hanging", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall(
      "bash",
      { command: isWin ? "Start-Sleep -Seconds 5" : "sleep 5", timeout_ms: 1000 },
      makeContext(cwd),
    );
    expect(out.output).toContain("Timed out");
  }, 20_000);

  it("starts a bb background task instead of holding the turn", async () => {
    const cwd = makeTempDir();
    let pid: number | null = null;
    // No usable `bb terminal` on this fake host, so the task falls back to a
    // detached process: the same registry, the same item, a log file to read.
    setBbCliRunnerForTests(async () => ({ stdout: "", stderr: "" }));
    try {
      const t0 = Date.now();
      const out = await executeToolCall("bash", { command: forever, background: true }, makeContext(cwd));
      const elapsed = Date.now() - t0;

      expect(elapsed).toBeLessThan(3000);
      expect(out.isError).toBe(false);
      expect(out.output).toContain("Started background task bg_");
      const taskId = /task=(bg_[a-z0-9]+)/.exec(out.output)?.[1];
      expect(taskId).toBeTruthy();
      expect(out.output).toContain("read the output: Get-Content");
      expect(out.output).toContain("You will be told when it exits");
      expect(out.uiItem).toMatchObject({ type: "command", exitCode: 0 });
      pid = listBackgroundTasks().find((task) => task.id === taskId)?.pid ?? null;
      expect(pid).not.toBeNull();
    } finally {
      killPid(pid);
    }
  }, 20_000);

  it("moves a command that outlives autoBackgroundMs to the background", async () => {
    const cwd = makeTempDir();
    let pid: number | null = null;
    try {
      const t0 = Date.now();
      const out = await executeToolCall(
        "bash",
        { command: forever, timeout_ms: 60_000 },
        { ...makeContext(cwd), autoBackgroundMs: 1500 },
      );
      const elapsed = Date.now() - t0;

      expect(elapsed).toBeLessThan(4000);
      expect(out.isError).toBe(false);
      expect(out.output).toContain("moved to the background");
      expect(out.output).toContain("log=");
      pid = pidOf(out.output);
      expect(pid).not.toBeNull();
    } finally {
      killPid(pid);
    }
  }, 20_000);

  it("keeps filling the log after the command is moved to the background", async () => {
    const cwd = makeTempDir();
    const ticker = isWin
      ? "while ($true) { Write-Output tick; Start-Sleep -Milliseconds 200 }"
      : "while :; do echo tick; sleep 0.2; done";
    let pid: number | null = null;
    try {
      const out = await executeToolCall(
        "bash",
        { command: ticker, timeout_ms: 60_000 },
        { ...makeContext(cwd), autoBackgroundMs: 400 },
      );
      expect(out.output).toContain("moved to the background");
      pid = pidOf(out.output);
      const logPath = /log=(.+)/.exec(out.output)?.[1]?.trim() ?? "";
      expect(logPath).not.toBe("");

      // The pipe has to stay drained once nobody awaits the child: a blocked
      // pipe would freeze a dev server that never stops printing.
      const deadline = Date.now() + 5000;
      let ticks = 0;
      while (Date.now() < deadline) {
        if (existsSync(logPath)) ticks = (readFileSync(logPath, "utf8").match(/tick/g) ?? []).length;
        if (ticks >= 3) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 100);
          timer.unref?.();
        });
      }
      expect(ticks).toBeGreaterThanOrEqual(3);
    } finally {
      killPid(pid);
    }
  }, 30_000);

  it("keeps the foreground path when the promotion is disabled", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall(
      "bash",
      { command: isWin ? "Write-Output done" : "echo done", timeout_ms: 10_000 },
      { ...makeContext(cwd), autoBackgroundMs: 0 },
    );
    expect(out.isError).toBe(false);
    expect(out.output).toContain("done");
    expect(out.output).not.toContain("moved to the background");
  }, 20_000);
});

describe("resolveAutoBackgroundMs", () => {
  const env = "BB_CCAPI_AUTO_BACKGROUND_MS";

  function withEnv(value: string | undefined, run: () => void): void {
    const original = process.env[env];
    if (value === undefined) delete process.env[env];
    else process.env[env] = value;
    try {
      run();
    } finally {
      if (original === undefined) delete process.env[env];
      else process.env[env] = original;
    }
  }

  it("defaults to 30s", () => {
    withEnv(undefined, () => expect(resolveAutoBackgroundMs()).toBe(30_000));
  });

  it("prefers an explicit value", () => {
    withEnv("9000", () => expect(resolveAutoBackgroundMs(1500)).toBe(1500));
  });

  it("keeps 0 and negatives as 0, which disables the promotion", () => {
    expect(resolveAutoBackgroundMs(0)).toBe(0);
    expect(resolveAutoBackgroundMs(-5)).toBe(0);
  });

  it("falls back to the environment, then to the default", () => {
    withEnv("2500", () => expect(resolveAutoBackgroundMs()).toBe(2500));
    withEnv("not-a-number", () => expect(resolveAutoBackgroundMs()).toBe(30_000));
    withEnv("", () => expect(resolveAutoBackgroundMs()).toBe(30_000));
  });
});

describe("wantsBackgroundTask", () => {
  it("treats an omitted or false flag as foreground", () => {
    expect(wantsBackgroundTask(undefined)).toBe(false);
    expect(wantsBackgroundTask(null)).toBe(false);
    expect(wantsBackgroundTask(false)).toBe(false);
  });

  it("starts a task for true", () => {
    expect(wantsBackgroundTask(true)).toBe(true);
  });

  it("keeps the retired string values working", () => {
    // A conversation that predates the boolean can still send one of these.
    for (const legacy of ["job", "terminal", "detached"]) {
      expect(wantsBackgroundTask(legacy)).toBe(true);
    }
    expect(wantsBackgroundTask("yes")).toBe(true);
  });
});

describe("resolveBbCommand", () => {
  const original = process.env.BB_CCAPI_BB_BIN;

  afterEach(() => {
    if (original === undefined) delete process.env.BB_CCAPI_BB_BIN;
    else process.env.BB_CCAPI_BB_BIN = original;
    resetBbCommandCacheForTests();
  });

  it.skipIf(process.platform !== "win32")(
    "launches a .cmd wrapper through node so the argv array survives",
    async () => {
      const dir = makeTempDir();
      writeFileSync(join(dir, "fake-bb.mjs"), "console.log(JSON.stringify(process.argv.slice(2)));\n", "utf8");
      const wrapper = join(dir, "fake-bb.cmd");
      // The wrapper bb ships looks exactly like this: cmd.exe would rewrite the
      // arguments, so the launch has to be `node <script>` with shell: false.
      writeFileSync(wrapper, '@echo off\r\nnode "%~dp0fake-bb.mjs" %*\r\n', "utf8");
      process.env.BB_CCAPI_BB_BIN = wrapper;
      resetBbCommandCacheForTests();

      const args = ["terminal", "create", "--thread", "t1", "--json"];
      const res = await runBbCliForTests(args, 20_000);
      expect(res.stderr).toBe("");
      expect(JSON.parse(res.stdout.trim())).toEqual(args);
    },
    30_000,
  );
});

describe("bash background tasks", () => {
  type CliCall = { stdout: string; stderr: string };
  const scriptDir = join(tmpdir(), "bb-ccapi-bg");

  /** Answers `terminal --help`, then hands every other call to `onCall`. */
  function installFakeCli(onCall: (args: string[]) => CliCall): string[][] {
    const calls: string[][] = [];
    setBbCliRunnerForTests(async (args) => {
      calls.push(args);
      if (args[0] === "terminal" && args[1] === "--help") {
        return {
          stdout:
            "Usage: bb terminal [options] [command]\n\nCommands:\n  list [options]                         List terminal sessions\n  create|start [options] [command...]    Create a terminal session\n",
          stderr: "",
        };
      }
      return onCall(args);
    });
    return calls;
  }

  /** The command line typed into the terminal, which is how the wrapper starts. */
  function sentText(calls: string[][]): string {
    const send = calls.find((call) => call[0] === "terminal" && call[1] === "send");
    expect(send).toBeDefined();
    const index = send?.indexOf("--text") ?? -1;
    expect(index).toBeGreaterThanOrEqual(0);
    return send?.[index + 1] ?? "";
  }

  /** A terminal that answers everything a running task asks for. */
  function answerRunningTerminal(terminalId: string): (args: string[]) => CliCall {
    return (args) => {
      if (args[1] === "create") return { stdout: `{"id":"${terminalId}"}`, stderr: "" };
      if (args[1] === "output") {
        return {
          stdout: '{"chunks":[],"nextSeq":0,"status":"running","exitCode":null}',
          stderr: "",
        };
      }
      return { stdout: '{"ok":true}', stderr: "" };
    };
  }

  it("starts the command in a bb terminal and reports the task", async () => {
    const cwd = makeTempDir();
    const calls = installFakeCli(answerRunningTerminal("term_1"));
    const out = await executeToolCall(
      "bash",
      { command: "echo probe-marker", background: true },
      makeContext(cwd),
    );

    expect(out.isError).toBe(false);
    expect(out.output).toContain("Started background task bg_");
    expect(out.output).toContain("task=bg_");
    expect(out.output).toContain("description=echo probe-marker");
    expect(out.output).toContain("bb terminal output term_1 --plain --tail-bytes 2000");
    expect(out.output).toContain("You will be told when it exits");
    expect(out.output).not.toContain("Get-Content");
    expect(out.uiItem).toMatchObject({ type: "command", command: "echo probe-marker", exitCode: 0 });

    // create names the thread and asks for JSON; send carries a script path, so
    // the command text never has to survive a shell line or an argv list.
    const create = calls.find((call) => call[0] === "terminal" && call[1] === "create");
    expect(create).toContain("--thread");
    expect(create).toContain("thr_tools");
    expect(create).toContain("--json");
    expect(create).toContain("--title");

    const text = sentText(calls);
    expect(text.startsWith(process.platform === "win32" ? "powershell.exe" : "/bin/bash")).toBe(true);
    const script = /"([^"]+)"$/.exec(text)?.[1] ?? "";
    expect(resolve(script).startsWith(resolve(scriptDir))).toBe(true);
    expect(existsSync(script)).toBe(true);
    const body = readFileSync(script, "utf8");
    expect(body).toContain("echo probe-marker");
    expect(body).toContain("__ccapi_exit=");
    expect(text).not.toContain("echo probe-marker");

    // Stopping from BB closes the terminal and settles the item.
    const taskId = /task=(bg_[a-z0-9]+)/.exec(out.output)?.[1] ?? "";
    expect(await stopBackgroundTask("thr_tools", taskId)).toBe(true);
    const stop = calls.find((call) => call[0] === "terminal" && call[1] === "stop");
    expect(stop).toContain("term_1");
    expect(existsSync(script)).toBe(false);
  }, 20_000);

  it("starts a task for a retired background value", async () => {
    const calls = installFakeCli(answerRunningTerminal("term_2"));
    const out = await executeToolCall(
      "bash",
      { command: "echo hi", background: "job" },
      makeContext(makeTempDir()),
    );

    expect(out.isError).toBe(false);
    expect(out.output).toContain("Started background task bg_");
    expect(calls.some((call) => call[0] === "terminal" && call[1] === "create")).toBe(true);
    const taskId = /task=(bg_[a-z0-9]+)/.exec(out.output)?.[1] ?? "";
    expect(await stopBackgroundTask("thr_tools", taskId)).toBe(true);
  }, 20_000);

  it("fails the call when bb reports no terminal id", async () => {
    const calls = installFakeCli(() => ({ stdout: '{"ok":false,"error":{"message":"nope"}}', stderr: "" }));
    const out = await executeToolCall(
      "bash",
      { command: "echo hi", background: true },
      makeContext(makeTempDir()),
    );

    expect(out.isError).toBe(true);
    expect(out.output).toContain("did not report a terminal id");
    expect(out.output).toContain('{"ok":false,"error":{"message":"nope"}}');
    expect(out.uiItem).toMatchObject({ type: "command", exitCode: 1 });
    // Nothing was started, so nothing was typed into a terminal.
    expect(calls.some((call) => call[1] === "send")).toBe(false);
  }, 20_000);

  it("closes the terminal when the command cannot be sent", async () => {
    const calls = installFakeCli((args) => {
      if (args[1] === "create") return { stdout: '{"id":"term_3"}', stderr: "" };
      if (args[1] === "send") return { stdout: '{"ok":false,"error":{"message":"no shell"}}', stderr: "" };
      return { stdout: '{"ok":true}', stderr: "" };
    });
    const out = await executeToolCall(
      "bash",
      { command: "echo hi", background: true },
      makeContext(makeTempDir()),
    );

    expect(out.isError).toBe(true);
    expect(out.output).toContain("no shell");
    const stop = calls.find((call) => call[0] === "terminal" && call[1] === "stop");
    expect(stop).toContain("term_3");
    expect(listBackgroundTasks()).toEqual([]);
  }, 20_000);
});

describe("dispatch", () => {
  it("rejects a disallowed tool", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall("read_file", { path: "a.txt" }, makeContext(cwd, { disallowedTools: new Set(["read_file"]) }));
    expect(out.isError).toBe(true);
    expect(out.output).toContain("disallowed");
  });

  it("names an unknown tool", async () => {
    const cwd = makeTempDir();
    const out = await executeToolCall("definitely_not_a_tool", {}, makeContext(cwd));
    expect(out.isError).toBe(true);
    expect(out.output).toContain("Unknown tool");
  });
});
