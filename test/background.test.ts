import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { threadDeltaSchema, type ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { afterEach, describe, expect, it } from "vitest";
import {
  createExitMarkerScanner,
  buildBackgroundScript,
  drainSettledNotes,
  findExitMarker,
  initBackground,
  listBackgroundTasks,
  pollBackgroundTasks,
  readPersistedBackgroundTasks,
  reconcileOnStart,
  registerPromotedTask,
  resetBackgroundForTests,
  resolveMechanism,
  setBackgroundHooksForTests,
  settleStatuses,
  skipKickoffEcho,
  startBackgroundTask,
  stopBackgroundTask,
  type BackgroundTestHooks,
} from "../src/background.js";
import { resetBbCliProbeForTests, setBbCliRunnerForTests } from "../src/tools.js";

/** The probe answer of a host whose `bb terminal` can create sessions. */
const TERMINAL_HELP =
  "Usage: bb terminal [options] [command]\n\nCommands:\n  list [options]                         List terminal sessions\n  create|start [options] [command...]    Create a terminal session\n";

const THREAD = "thr_bg";

const dataDirs: string[] = [];

interface Emitted {
  threadId: string;
  deltas: ThreadDelta[];
}

function setup(options: { hooks?: BackgroundTestHooks } = {}): {
  emitted: Emitted[];
  dataDir: string;
} {
  const dataDir = mkdtempSync(join(tmpdir(), "ccapi-bg-"));
  dataDirs.push(dataDir);
  const emitted: Emitted[] = [];
  initBackground({
    emit: (threadId, deltas) => emitted.push({ threadId, deltas }),
    dataDir,
  });
  if (options.hooks !== undefined) setBackgroundHooksForTests(options.hooks);
  return { emitted, dataDir };
}

/** Hooks that never touch a real process. */
function fakeProcesses(alive: () => boolean, pid = 4242): {
  hooks: BackgroundTestHooks;
  killed: number[];
} {
  const killed: number[] = [];
  return {
    killed,
    hooks: {
      spawn: () => ({ pid, spawnError: "" }),
      kill: (target) => killed.push(target),
      isAlive: () => alive(),
    },
  };
}

/** Answers `terminal --help` and whatever `onCall` returns for the rest. */
function fakeTerminal(
  onCall: (args: string[]) => { stdout: string; stderr: string },
): string[][] {
  const calls: string[][] = [];
  setBbCliRunnerForTests(async (args) => {
    calls.push(args);
    if (args[0] === "terminal" && args[1] === "--help") return { stdout: TERMINAL_HELP, stderr: "" };
    return onCall(args);
  });
  return calls;
}

function lastCloseDelta(emitted: Emitted[]): ThreadDelta {
  const delta = emitted.at(-1)?.deltas.at(-1);
  expect(delta).toBeDefined();
  expect(delta?.kind).toBe("item.close");
  return delta!;
}

afterEach(() => {
  resetBackgroundForTests();
  resetBbCliProbeForTests();
  delete process.env.BB_CCAPI_BACKGROUND_MODE;
  for (const dir of dataDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("thread item deltas", () => {
  it("opens and closes a backgroundTask item the SDK schema accepts", async () => {
    const { emitted, dataDir } = setup();
    fakeTerminal((args) => {
      if (args[1] === "create") return { stdout: '{"id":"term_1"}', stderr: "" };
      if (args[1] === "output") {
        return { stdout: '{"chunks":[],"nextSeq":0,"status":"running","exitCode":null}', stderr: "" };
      }
      return { stdout: '{"ok":true}', stderr: "" };
    });

    const { task } = await startBackgroundTask({
      command: "npm run dev",
      cwd: dataDir,
      ctx: { threadId: THREAD },
      mechanism: "terminal",
    });

    const open = emitted[0]?.deltas[0];
    expect(open).toMatchObject({
      kind: "item.open",
      attach: "currentOrLast",
      key: { providerItemId: task.id },
      item: {
        type: "backgroundTask",
        familyId: task.id,
        taskType: "local_bash",
        status: "pending",
        taskStatus: "running",
        stoppable: true,
      },
    });
    expect(threadDeltaSchema.safeParse(open).success).toBe(true);
    expect(emitted[0]?.threadId).toBe(THREAD);

    // A running snapshot follows the open, so BB has a thread-scoped
    // `item/backgroundTask/progress` for the task while it runs.
    const progress = emitted[0]?.deltas[1];
    expect(progress).toMatchObject({
      kind: "item.progress",
      key: { providerItemId: task.id },
      snapshot: { type: "backgroundTask", taskStatus: "running" },
    });
    expect(threadDeltaSchema.safeParse(progress).success).toBe(true);

    expect(await stopBackgroundTask(THREAD, task.id)).toBe(true);
    const close = lastCloseDelta(emitted);
    expect(close).toMatchObject({
      kind: "item.close",
      status: "interrupted",
      item: { type: "backgroundTask", taskStatus: "killed" },
    });
    expect(threadDeltaSchema.safeParse(close).success).toBe(true);
  });

  it("settles a terminal task from a marker split across two reads", async () => {
    const { emitted, dataDir } = setup();
    let reads = 0;
    fakeTerminal((args) => {
      if (args[1] === "create") return { stdout: '{"id":"term_9"}', stderr: "" };
      if (args[1] === "output") {
        // A real shell echoes the kickoff line, then runs the wrapper.
        const scriptPath = listBackgroundTasks()[0]?.scriptPath ?? "";
        const echo = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"\r\n`;
        const chunks = [`${echo}\u001b[32mhello\u001b[0m\r\n__ccapi_ex`, "it=0\r\n"];
        const text = chunks[reads] ?? "";
        reads += 1;
        return {
          stdout: JSON.stringify({
            chunks: text.length > 0 ? [{ seq: reads, dataBase64: Buffer.from(text, "utf8").toString("base64") }] : [],
            nextSeq: reads,
            status: "running",
            exitCode: null,
          }),
          stderr: "",
        };
      }
      return { stdout: '{"ok":true}', stderr: "" };
    });

    const { task } = await startBackgroundTask({
      command: "echo hi",
      cwd: dataDir,
      ctx: { threadId: THREAD },
      mechanism: "terminal",
    });

    // The first read ends mid-marker: nothing may settle yet.
    await pollBackgroundTasks();
    expect(listBackgroundTasks().map((entry) => entry.id)).toEqual([task.id]);

    await pollBackgroundTasks();
    expect(listBackgroundTasks()).toEqual([]);
    const close = lastCloseDelta(emitted);
    expect(close).toMatchObject({ kind: "item.close", status: "completed" });
    expect(threadDeltaSchema.safeParse(close).success).toBe(true);
    // The mirror is plain text: escapes never reach the note.
    expect(readFileSync(task.logPath, "utf8")).toContain("hello");
    expect(readFileSync(task.logPath, "utf8")).not.toContain("\u001b[32m");
  });
});

describe("exit marker", () => {
  it("reads a code from a plain marker", () => {
    expect(findExitMarker("out\n__ccapi_exit=0\n")).toBe(0);
    expect(findExitMarker("out\n__ccapi_exit=1\n")).toBe(1);
    expect(findExitMarker("out\n__ccapi_exit=-1\n")).toBe(-1);
  });

  it("has no answer without a marker", () => {
    expect(findExitMarker("still running")).toBeNull();
    expect(findExitMarker("__ccapi_exit=")).toBeNull();
  });

  it("keeps the last marker when a redrawn prompt repeats one", () => {
    expect(findExitMarker("__ccapi_exit=2\nnoise\n__ccapi_exit=0\n")).toBe(0);
    const scanner = createExitMarkerScanner();
    expect(scanner.push("__ccapi_exit=2 __ccapi_exit=0")).toBe(0);
    expect(scanner.exitCode).toBe(0);
  });

  it("finds a marker that arrives in two reads", () => {
    const scanner = createExitMarkerScanner();
    expect(scanner.push("doing work\n__ccapi_ex")).toBeNull();
    expect(scanner.push("it=7\n")).toBe(7);
    expect(scanner.exitCode).toBe(7);
  });
});

describe("settle statuses", () => {
  it("turns an exit code into a completed or failed item", () => {
    expect(settleStatuses({ kind: "exit", exitCode: 0 })).toEqual({
      status: "completed",
      taskStatus: "completed",
    });
    // A detached child that died without a code cannot be called a failure.
    expect(settleStatuses({ kind: "exit", exitCode: null })).toEqual({
      status: "completed",
      taskStatus: "completed",
    });
    expect(settleStatuses({ kind: "exit", exitCode: 1 })).toEqual({
      status: "failed",
      taskStatus: "failed",
    });
    expect(settleStatuses({ kind: "exit", exitCode: -1 })).toEqual({
      status: "failed",
      taskStatus: "failed",
    });
  });

  it("reports a stop and a lost host interruption differently", () => {
    expect(settleStatuses({ kind: "stopped" })).toEqual({
      status: "interrupted",
      taskStatus: "killed",
    });
    expect(settleStatuses({ kind: "interrupted" })).toEqual({
      status: "interrupted",
      taskStatus: "stopped",
    });
  });
});

describe("registry", () => {
  it("persists a running task and reads it back", async () => {
    const { dataDir } = setup({ hooks: fakeProcesses(() => true).hooks });
    const { task } = await startBackgroundTask({
      command: "npm run dev",
      cwd: dataDir,
      ctx: { threadId: THREAD },
      mechanism: "detached",
    });

    const persisted = readPersistedBackgroundTasks();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      id: task.id,
      threadId: THREAD,
      mechanism: "detached",
      command: "npm run dev",
      pid: 4242,
    });
    expect(persisted[0]?.logPath).toBe(task.logPath);
  });

  it("closes only the records this process does not hold", async () => {
    const { emitted, dataDir } = setup({ hooks: fakeProcesses(() => true).hooks });
    const { task } = await startBackgroundTask({
      command: "npm run dev",
      cwd: dataDir,
      ctx: { threadId: THREAD },
      mechanism: "detached",
    });

    // A live task survives a reconcile: this process is still following it.
    expect(reconcileOnStart(undefined, THREAD)).toBe(0);
    expect(readPersistedBackgroundTasks()).toHaveLength(1);

    // A restart forgets everything in memory; the file is all that is left.
    resetBackgroundForTests();
    expect(listBackgroundTasks()).toEqual([]);
    const closed = reconcileOnStart((threadId, deltas) => emitted.push({ threadId, deltas }));
    expect(closed).toBe(1);
    expect(readPersistedBackgroundTasks()).toEqual([]);

    const close = lastCloseDelta(emitted);
    expect(close).toMatchObject({
      kind: "item.close",
      key: { providerItemId: task.id },
      status: "interrupted",
      item: { taskStatus: "stopped" },
    });
    expect(threadDeltaSchema.safeParse(close).success).toBe(true);
    expect(drainSettledNotes(THREAD)).toContain("was interrupted");
  });

  it("leaves another thread's records alone during a scoped reconcile", async () => {
    const { dataDir } = setup({ hooks: fakeProcesses(() => true).hooks });
    await startBackgroundTask({
      command: "sleep 1",
      cwd: dataDir,
      ctx: { threadId: "thr_other" },
      mechanism: "detached",
    });
    resetBackgroundForTests();

    expect(reconcileOnStart(undefined, THREAD)).toBe(0);
    expect(readPersistedBackgroundTasks()).toHaveLength(1);
    // The other thread's record is closed when the host starts, not before.
    expect(reconcileOnStart(undefined)).toBe(1);
    expect(readPersistedBackgroundTasks()).toEqual([]);
  });
});

describe("stopBackgroundTask", () => {
  it("stops a terminal task through the CLI", async () => {
    const { emitted, dataDir } = setup();
    const calls = fakeTerminal((args) => {
      if (args[1] === "create") return { stdout: '{"id":"term_5"}', stderr: "" };
      return { stdout: '{"ok":true}', stderr: "" };
    });
    const { task } = await startBackgroundTask({
      command: "npm run dev",
      cwd: dataDir,
      ctx: { threadId: THREAD },
      mechanism: "terminal",
    });

    expect(await stopBackgroundTask(THREAD, task.id)).toBe(true);
    const stop = calls.find((call) => call[0] === "terminal" && call[1] === "stop");
    expect(stop).toEqual(["terminal", "stop", "term_5", "--json"]);
    expect(lastCloseDelta(emitted)).toMatchObject({
      status: "interrupted",
      item: { taskStatus: "killed" },
    });
    expect(drainSettledNotes(THREAD)).toContain("was stopped");
  });

  it("kills a detached task by its pid", async () => {
    const fake = fakeProcesses(() => true);
    const { emitted, dataDir } = setup({ hooks: fake.hooks });
    const { task } = await startBackgroundTask({
      command: "npm run dev",
      cwd: dataDir,
      ctx: { threadId: THREAD },
      mechanism: "detached",
    });

    expect(await stopBackgroundTask(THREAD, task.id)).toBe(true);
    expect(fake.killed).toEqual([4242]);
    expect(listBackgroundTasks()).toEqual([]);
    expect(lastCloseDelta(emitted)).toMatchObject({ item: { taskStatus: "killed" } });
  });

  it("answers false for a task this host does not run", async () => {
    setup();
    expect(await stopBackgroundTask(THREAD, "bg_unknown000")).toBe(false);
    expect(await stopBackgroundTask("thr_other", "bg_unknown000")).toBe(false);
  });
});

describe("drainSettledNotes", () => {
  it("reports the exit code, the elapsed time and the tail", async () => {
    const { dataDir } = setup();
    const logPath = join(dataDir, "promoted.log");
    writeFileSync(logPath, "compiling\n__ccapi_exit=1\n", "utf8");
    registerPromotedTask({
      pid: 4242,
      logPath,
      command: "npm run dev",
      cwd: dataDir,
      threadId: THREAD,
      startedAt: Date.now() - 42_000,
    });
    await pollBackgroundTasks();

    const note = drainSettledNotes(THREAD);
    expect(note).toContain("Background task bg_");
    expect(note).toContain("(npm run dev)");
    expect(note).toContain("finished with exit code 1 after 42s.");
    expect(note).toContain("Last output:");
    expect(note).toContain("compiling");
    // The queue is drained, so a second turn is not told the same thing twice.
    expect(drainSettledNotes(THREAD)).toBeNull();
  });

  it("lists several finished tasks as bullets", async () => {
    const { dataDir } = setup();
    const first = join(dataDir, "a.log");
    const second = join(dataDir, "b.log");
    writeFileSync(first, "alpha\n__ccapi_exit=0\n", "utf8");
    writeFileSync(second, "beta\n__ccapi_exit=1\n", "utf8");
    registerPromotedTask({
      pid: 1,
      logPath: first,
      command: "echo a",
      cwd: dataDir,
      threadId: THREAD,
      startedAt: Date.now() - 2_000,
    });
    registerPromotedTask({
      pid: 2,
      logPath: second,
      command: "echo b",
      cwd: dataDir,
      threadId: THREAD,
      startedAt: Date.now() - 3_000,
    });
    await pollBackgroundTasks();

    const note = drainSettledNotes(THREAD);
    expect(note).toContain("- Background task bg_");
    expect(note).toContain("(echo a) finished with exit code 0");
    expect(note).toContain("(echo b) finished with exit code 1");
    expect(note).toContain("  Last output:");
    expect(note?.split("\n\n")).toHaveLength(2);
  });
});

describe("terminal echo", () => {
  it("drops the shell's echo of the kickoff line", () => {
    const state = { echoSeen: false, pending: "" };
    const scriptPath = "C:\\tmp\\bb-ccapi-bg\\bg_abc1234567.ps1";
    // The line editor echoes in pieces, redrawing as it goes.
    expect(skipKickoffEcho(state, 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\\tmp\\b', scriptPath)).toBe("");
    expect(skipKickoffEcho(state, 'b-ccapi-bg\\bg_abc12', scriptPath)).toBe("");
    // The echo finishes with the script path and its closing quote; the output
    // after it is the command's own.
    expect(skipKickoffEcho(state, '34567.ps1"\r\nhello\r\n__ccapi_exit=0\r\n', scriptPath)).toBe(
      "\r\nhello\r\n__ccapi_exit=0\r\n",
    );
    expect(state.echoSeen).toBe(true);
    // Once the echo is behind us, nothing is filtered.
    expect(skipKickoffEcho(state, "more output", scriptPath)).toBe("more output");
  });
});

describe("background script", () => {
  it("wraps a win32 command so the marker line comes last", () => {
    const script = buildBackgroundScript({
      platform: "win32",
      command: "npm run dev",
      cwd: "C:\\Users\\o'brien\\work tree",
    });
    expect(script.extension).toBe("ps1");
    expect(script.body).toContain("Set-Location -LiteralPath 'C:\\Users\\o''brien\\work tree'");
    expect(script.body).toContain("npm run dev");
    expect(script.body).toContain("$LASTEXITCODE");
    expect(script.body).toContain('Write-Output "__ccapi_exit=$cc"');
    expect(script.body.trimEnd().split("\n").at(-1)).toBe('Write-Output "__ccapi_exit=$cc"');
  });

  it("wraps a POSIX command the same way", () => {
    const script = buildBackgroundScript({
      platform: "linux",
      command: "npm run dev",
      cwd: "/home/o'brien/work tree",
    });
    expect(script.extension).toBe("sh");
    expect(script.body).toContain("cd '/home/o'\\''brien/work tree'");
    expect(script.body).toContain("npm run dev");
    expect(script.body).toContain('echo "__ccapi_exit=$?"');
    expect(script.body.trimEnd().split("\n").at(-1)).toBe('echo "__ccapi_exit=$?"');
  });
});

describe("mechanism selection", () => {
  it("honours BB_CCAPI_BACKGROUND_MODE", async () => {
    setup();
    process.env.BB_CCAPI_BACKGROUND_MODE = "detached";
    expect(await resolveMechanism()).toBe("detached");
    process.env.BB_CCAPI_BACKGROUND_MODE = "terminal";
    expect(await resolveMechanism()).toBe("terminal");
  });

  it("uses a terminal when the CLI has one", async () => {
    setup();
    const calls = fakeTerminal(() => ({ stdout: "", stderr: "" }));
    expect(await resolveMechanism()).toBe("terminal");
    expect(calls).toEqual([["terminal", "--help"]]);
  });

  it("falls back to a detached process, and asks only once", async () => {
    setup();
    let calls = 0;
    setBbCliRunnerForTests(async () => {
      calls += 1;
      return { stdout: "Usage: bb terminal [options]\n", stderr: "" };
    });
    expect(await resolveMechanism()).toBe("detached");
    expect(await resolveMechanism()).toBe("detached");
    expect(calls).toBe(1);
  });
});
