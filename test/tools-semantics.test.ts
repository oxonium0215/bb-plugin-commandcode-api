import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bbSupportsTerminalJob,
  executeToolCall,
  resetBbCliProbeForTests,
  resolveAutoBackgroundMs,
  resolveBackgroundTarget,
  setBbCliRunnerForTests,
  type ToolRunContext,
} from "../src/tools.js";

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

  it("returns at once with a pid and a log file when background: true", async () => {
    const cwd = makeTempDir();
    let pid: number | null = null;
    try {
      const t0 = Date.now();
      const out = await executeToolCall("bash", { command: forever, background: true }, makeContext(cwd));
      const elapsed = Date.now() - t0;

      expect(elapsed).toBeLessThan(2000);
      expect(out.isError).toBe(false);
      expect(out.output).toContain("Started in the background");
      pid = pidOf(out.output);
      const logPath = /log=(.+)/.exec(out.output)?.[1]?.trim();
      expect(pid).not.toBeNull();
      expect(logPath).toBeTruthy();
      expect(existsSync(logPath!)).toBe(true);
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

describe("resolveBackgroundTarget", () => {
  const resolve = (requested: unknown, jobAvailable: boolean, platform: NodeJS.Platform = "linux") =>
    resolveBackgroundTarget({ requested, platform, jobAvailable });

  it("treats an omitted or false flag as foreground", () => {
    expect(resolve(undefined, true)).toEqual({ target: "foreground" });
    expect(resolve(null, true)).toEqual({ target: "foreground" });
    expect(resolve(false, true)).toEqual({ target: "foreground" });
    expect(resolve(false, false)).toEqual({ target: "foreground" });
  });

  it("tracks background: true when bb can track it, and detaches otherwise", () => {
    expect(resolve(true, true)).toEqual({ target: "job" });
    expect(resolve(true, false)).toEqual({ target: "detached" });
  });

  it("errors when a job is demanded and bb cannot run one", () => {
    const res = resolve("job", false);
    expect("error" in res).toBe(true);
    if (!("error" in res)) return;
    expect(res.error).toContain("terminal-job is not available");
    expect(res.error).toContain('background: "detached"');
  });

  it("keeps an explicit job request when it is available", () => {
    expect(resolve("job", true)).toEqual({ target: "job" });
  });

  it("honours an explicit detached request either way", () => {
    expect(resolve("detached", true)).toEqual({ target: "detached" });
    expect(resolve("detached", false)).toEqual({ target: "detached" });
  });

  it("rejects anything else", () => {
    for (const bad of ["yes", "", 1, 0, {}]) {
      const res = resolve(bad, true);
      expect("error" in res).toBe(true);
      if ("error" in res) expect(res.error).toContain("background must be");
    }
  });

  it("does not promise a job on a platform terminal-job cannot target", () => {
    expect(resolve(true, false, "win32")).toEqual({ target: "detached" });
    const res = resolve("job", false, "win32");
    expect("error" in res).toBe(true);
    if ("error" in res) expect(res.error).toContain("does not support Windows");
  });
});

describe("bash terminal jobs", () => {
  type CliCall = { stdout: string; stderr: string };

  /** Answers the capability probe, then hands the run call to `onRun`. */
  function installFakeCli(onRun: (args: string[]) => Promise<CliCall>): string[][] {
    const calls: string[][] = [];
    setBbCliRunnerForTests(async (args) => {
      calls.push(args);
      if (args[0] === "terminal-job" && args[1] === "--help") {
        return { stdout: "Usage: bb terminal-job <run|show|list>\n  bb terminal-job run --title ...", stderr: "" };
      }
      return onRun(args);
    });
    return calls;
  }

  afterEach(() => {
    resetBbCliProbeForTests();
  });

  it("reports the tracked job and terminal ids bb returns", async () => {
    const calls = installFakeCli(async () => ({ stdout: '{"jobId":"job_1","terminalId":"term_1"}', stderr: "" }));
    const out = await executeToolCall("bash", { command: "echo hi", background: "job" }, makeContext(makeTempDir()));

    expect(out.isError).toBe(false);
    expect(out.output).toContain("tracked bb terminal job");
    expect(out.output).toContain("job=job_1");
    expect(out.output).toContain("terminal=term_1");
    expect(out.output).toContain("bb terminal-job show job_1 --json");
    expect(out.output).toContain("bb terminal output term_1 --plain");
    expect(out.uiItem).toMatchObject({ type: "command", exitCode: 0 });

    // The command travels as argv after `--`, never as a shell string.
    const run = calls.find((call) => call[0] === "terminal-job" && call[1] === "run");
    expect(run).toBeDefined();
    expect(run).toContain("--notify-thread");
    expect(run).toContain("--artifact-root");
    expect(run?.at(-3)).toBe("/bin/bash");
    expect(run?.at(-2)).toBe("-lc");
    expect(run?.at(-1)).toContain("&& echo hi");
  });

  it("shows the raw output when bb prints no JSON", async () => {
    installFakeCli(async () => ({ stdout: "not json at all", stderr: "" }));
    const out = await executeToolCall("bash", { command: "echo hi", background: "job" }, makeContext(makeTempDir()));

    expect(out.isError).toBe(false);
    expect(out.output).toContain("raw output");
    expect(out.output).toContain("not json at all");
  });

  it("fails the call when the CLI itself cannot run", async () => {
    installFakeCli(async () => {
      throw new Error("spawn bb ENOENT");
    });
    const out = await executeToolCall("bash", { command: "echo hi", background: "job" }, makeContext(makeTempDir()));

    expect(out.isError).toBe(true);
    expect(out.output).toContain("spawn bb ENOENT");
    expect(out.uiItem).toMatchObject({ type: "command", exitCode: 1 });
  });

  it("rejects an unknown background value without probing for terminal-job", async () => {
    const calls = installFakeCli(async () => ({ stdout: "", stderr: "" }));
    const out = await executeToolCall("bash", { command: "echo hi", background: "yes" }, makeContext(makeTempDir()));

    expect(out.isError).toBe(true);
    expect(out.output).toContain('background must be true, false, "job", or "detached"');
    expect(calls).toHaveLength(0);
  });

  it.skipIf(process.platform !== "win32")("never probes terminal-job on Windows", async () => {
    let calls = 0;
    setBbCliRunnerForTests(async () => {
      calls += 1;
      return { stdout: "terminal-job run", stderr: "" };
    });

    expect(await bbSupportsTerminalJob()).toBe(false);
    expect(calls).toBe(0);
  });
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
