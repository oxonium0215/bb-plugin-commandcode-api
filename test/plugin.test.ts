import { providerUsageResultSchema } from "@get-bb/plugin-sdk/provider-bridge";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.js";
import {
  AccountStateStore,
  fingerprintKey,
  maskApiKey,
} from "../src/account-state.js";
import { runAgentTurn, type LiveThreadSession } from "../src/agent.js";
import {
  readLocalAuthKey,
  resolveCommandCodeAccountPool,
} from "../src/auth.js";
import {
  clientSchema,
  dropNullArguments,
  parseRetryAfterMs,
} from "../src/gateway.js";
import { parseModelsMarkdown, pickBestVisionModel } from "../src/models.js";
import {
  buildProviderUsageWindows,
  buildUsageV1Windows,
  canPlanAccessModel,
  detectAccountPlan,
  formatPlanLabel,
  formatUsageResult,
  formatUsageV1Resource,
  getPlanMonthlyCapUsd,
  getPlanRank,
} from "../src/plan.js";
import {
  ThreadSessionStore,
  isStoredThreadRestorable,
} from "../src/session-store.js";
import { compactHistory } from "../src/history.js";
import { buildThreadIdentityDeltas } from "../src/identity.js";
import { executeToolCall } from "../src/tools.js";
import {
  providerUsageV1RpcContract,
  type AccountsStatePayload,
} from "../src/shared-contract.js";

const tempDirs: string[] = [];

type GatewayMessageLike = { role: string; content: unknown };

function makeTempDir(prefix = "ccapi-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("bb-plugin-commandcode-api", () => {
  it("registers commandcode-api provider via BB plugin factory", async () => {
    const host = createFakePluginHost({ pluginId: "commandcode-api" });
    await plugin(host.bb);
    const reg =
      host.harness.inspection.registrations.providerRegistrations.find(
        (p) => p.id === "commandcode-api",
      );
    expect(reg?.id).toBe("commandcode-api");
    expect(reg?.maintenance?.usage).toBe(true);
    await host.harness.lifecycle.dispose();
  });

  it("wraps optional schema properties as nullable and strips nulls back", () => {
    const schema = {
      type: "object",
      properties: {
        path: { type: "string" },
        start_line: { type: "integer" },
      },
      required: ["path"],
    };
    const wire = clientSchema(schema) as {
      properties: {
        path: { type?: string };
        start_line: { anyOf?: Array<{ type: string }> };
      };
    };
    expect(wire.properties.path.type).toBe("string");
    expect(
      wire.properties.start_line.anyOf?.some((x) => x.type === "null"),
    ).toBe(true);

    const cleaned = dropNullArguments(
      { path: "a.ts", start_line: null },
      schema,
    );
    expect(cleaned).toEqual({ path: "a.ts" });
  });

  it("parses Command Code markdown model catalog and filters Go rows", () => {
    const md = [
      "| `deepseek/deepseek-v4.1-flash` | DeepSeek V4.1 Flash | 1M | low, medium, high, max | $0.1/$0.2 | Go and above | Coding |",
      "| `anthropic/claude-opus-4` | Opus 4 | 200k | high | $15/$75 | Max | Reasoning |",
    ].join("\n");
    const map = parseModelsMarkdown(md);
    expect(map.get("deepseek/deepseek-v4.1-flash")?.minPlan).toBe(
      "Go and above",
    );
    expect(map.get("deepseek/deepseek-v4.1-flash")?.efforts).toEqual([
      "low",
      "medium",
      "high",
      "max",
    ]);
    expect(map.get("anthropic/claude-opus-4")?.minPlan).toBe("Max");
  });

  it("resolves the pool from env and never from ~/.commandcode/auth.json", () => {
    const home = makeTempDir();
    // Explicit env only: a `COMMANDCODE_API_KEY` exported by whoever runs the
    // tests would otherwise be indistinguishable from the one added below.
    for (const name of [
      "COMMANDCODE_API_KEY",
      "COMMAND_CODE_API_KEY",
      "COMMANDCODE_API_KEYS",
      "COMMAND_CODE_API_KEYS",
      "COMMANDCODE_ACCOUNTS",
    ]) {
      delete process.env[name];
    }

    expect(
      resolveCommandCodeAccountPool({ envVars: {}, homeDir: home }).accounts,
    ).toEqual([]);
    expect(
      resolveCommandCodeAccountPool({
        envVars: { COMMANDCODE_API_KEY: "user_env" },
        homeDir: home,
      }).accounts.map((a) => [a.apiKey, a.source]),
    ).toEqual([["user_env", "env"]]);

    // `cmd login` on this machine is reported, but the key stays out of the
    // pool until the screen imports it.
    const authDir = join(home, ".commandcode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, "auth.json"),
      JSON.stringify({ apiKey: "user_file", userName: "yugo" }),
    );
    const pool = resolveCommandCodeAccountPool({ envVars: {}, homeDir: home });
    expect(pool.accounts).toEqual([]);
    expect(pool.localAuth).toMatchObject({ present: true, label: "yugo" });
    expect(
      resolveCommandCodeAccountPool({
        envVars: { COMMANDCODE_API_KEY: "user_env" },
        homeDir: home,
      }).accounts.map((a) => a.apiKey),
    ).toEqual(["user_env"]);
  });

  it("executes builtin read/write/edit/grep/glob tools and enforces workspace bounds", async () => {
    const cwd = makeTempDir();
    const ctx = {
      cwd,
      permissionMode: "accept-edits" as const,
      threadId: "thr_1",
      providerThreadId: "ccapi_1",
      disallowedTools: new Set<string>(),
      dynamicTools: [],
      toolCallTracker: {
        forwardToolCall: async () => ({ content: "", isError: false }),
        handleToolCallResponse: () => false,
        resolvePendingToolCalls: () => {},
      },
      signal: new AbortController().signal,
    };

    const writeRes = await executeToolCall(
      "write_file",
      { path: "src/app.ts", content: "const a = 1;\nconst b = 2;\n" },
      ctx,
    );
    expect(writeRes.isError).toBe(false);

    const editRes = await executeToolCall(
      "edit_file",
      {
        path: "src/app.ts",
        edits: [
          { old_text: "const a = 1;", new_text: "const a = 10;" },
          { old_text: "const b = 2;", new_text: "const b = 20;" },
        ],
      },
      ctx,
    );
    expect(editRes.isError).toBe(false);
    expect(readFileSync(join(cwd, "src/app.ts"), "utf8")).toContain(
      "const a = 10;\nconst b = 20;",
    );

    const readRes = await executeToolCall(
      "read_file",
      { path: "src/app.ts", start_line: 2, end_line: 2 },
      ctx,
    );
    expect(readRes.output).toContain("2: const b = 20;");

    const grepRes = await executeToolCall(
      "grep",
      { pattern: "const b = 20" },
      ctx,
    );
    expect(grepRes.output).toContain("app.ts");

    const globRes = await executeToolCall("glob", { pattern: "**/*.ts" }, ctx);
    expect(globRes.output).toContain("src/app.ts");

    const outsideRes = await executeToolCall(
      "write_file",
      { path: "../escape.txt", content: "nope" },
      ctx,
    );
    expect(outsideRes.isError).toBe(true);
    expect(outsideRes.output).toContain("Permission denied");
  });

  it("announces thread.identity so BB can dispatch later sends to the provider session", () => {
    expect(buildThreadIdentityDeltas("ccapi_abc123")).toEqual([
      { kind: "thread.started" },
      { kind: "thread.identity", providerThreadId: "ccapi_abc123" },
    ]);
  });

  it("persists and restores thread history via ThreadSessionStore", () => {
    const dataDir = makeTempDir();
    const store = new ThreadSessionStore(dataDir);
    store.save({
      providerThreadId: "ccapi_abc",
      cwd: "/repo",
      model: "deepseek/deepseek-v4.1-flash",
      reasoningLevel: "max",
      messages: [{ role: "user", content: "hello" }],
      totalUsage: {
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 5,
        reasoningOutputTokens: 0,
        totalTokens: 15,
      },
    });
    const loaded = store.load("ccapi_abc");
    expect(loaded?.messages).toEqual([{ role: "user", content: "hello" }]);
    expect(loaded?.totalUsage.totalTokens).toBe(15);
    expect(isStoredThreadRestorable(loaded)).toBe(true);
  });

  it("does not advertise an empty thread as restorable and removes discarded sessions", () => {
    const dataDir = makeTempDir();
    const store = new ThreadSessionStore(dataDir);
    const empty = {
      providerThreadId: "ccapi_empty",
      cwd: "/repo",
      messages: [],
      totalUsage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: 0,
      },
    };
    store.save(empty);
    expect(store.load("ccapi_empty")).not.toBeNull();
    expect(isStoredThreadRestorable(store.load("ccapi_empty"))).toBe(false);
    expect(isStoredThreadRestorable(null)).toBe(false);

    store.remove("ccapi_empty");
    expect(store.load("ccapi_empty")).toBeNull();
  });

  it("compacts history by offloading the oldest images and dropping the oldest turns", () => {
    const image = "x".repeat(1_000);
    const withImages: GatewayMessageLike[] = [
      {
        role: "user",
        content: [{ type: "image", image, mimeType: "image/png" }],
      },
      { role: "assistant", content: [{ type: "text", text: "seen" }] },
      {
        role: "user",
        content: [{ type: "image", image, mimeType: "image/png" }],
      },
      { role: "assistant", content: [{ type: "text", text: "seen" }] },
    ];
    const offloaded = compactHistory(withImages as never, {
      maxImageBytes: 1_500,
    });
    const firstPart = (offloaded[0]!.content as Array<{ type: string }>)[0]!;
    expect(firstPart.type).toBe("text");
    const secondPart = (offloaded[2]!.content as Array<{ type: string }>)[0]!;
    expect(secondPart.type).toBe("image");

    const turns: GatewayMessageLike[] = [
      { role: "user", content: "one".repeat(500) },
      {
        role: "assistant",
        content: [{ type: "text", text: "one".repeat(500) }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "read_file",
            output: { type: "text", value: "x" },
          },
        ],
      },
      { role: "user", content: "two".repeat(500) },
      {
        role: "assistant",
        content: [{ type: "text", text: "two".repeat(500) }],
      },
    ];
    const trimmed = compactHistory(turns as never, { maxChars: 2_500 });
    expect(trimmed).toHaveLength(2);
    expect((trimmed[0]!.content as string).startsWith("two")).toBe(true);

    expect(compactHistory(turns as never, { maxChars: 1_000_000 })).toBe(turns);
  });

  it("compacts below the budget so repeated small additions do not rewrite history every turn", () => {
    const image = "x".repeat(1_000);
    const messages = (count: number): GatewayMessageLike[] =>
      Array.from({ length: count }, (_, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content:
          index % 2 === 0
            ? [{ type: "image", image, mimeType: "image/png" }]
            : [{ type: "text", text: "seen" }],
      }));

    // Six images exceed the 3_000-char budget, so compaction runs and must land
    // well under it (75%) instead of at the boundary.
    const compacted = compactHistory(messages(12) as never, {
      maxImageBytes: 3_000,
    });
    const retained = (
      compacted as Array<{ content: Array<{ type: string }> }>
    ).filter((message) =>
      message.content.some((part) => part.type === "image"),
    ).length;
    expect(retained).toBeLessThanOrEqual(2);

    // Adding one more exchange must not change the already-compacted history.
    const grown = [...compacted, ...(messages(2) as never[])];
    expect(compactHistory(grown as never, { maxImageBytes: 3_000 })).toBe(
      grown,
    );
  });

  it("reads what cmd login wrote so the machine can import it", () => {
    const home = makeTempDir();
    // No file at all is an answer, not an error: there is nothing to import.
    expect(readLocalAuthKey(home)).toEqual({ apiKey: null, label: null });

    const authDir = join(home, ".commandcode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, "auth.json"),
      JSON.stringify({ apiKey: "user_local", userName: "yugo" }),
    );
    expect(readLocalAuthKey(home)).toEqual({
      apiKey: "user_local",
      label: "yugo",
    });

    // `userId` stands in when the file has no user name.
    writeFileSync(
      join(authDir, "auth.json"),
      JSON.stringify({ apiKey: "user_local", userId: "u-1" }),
    );
    expect(readLocalAuthKey(home)).toEqual({
      apiKey: "user_local",
      label: "u-1",
    });

    // A file without a key has nothing to import.
    writeFileSync(
      join(authDir, "auth.json"),
      JSON.stringify({ userName: "yugo" }),
    );
    expect(readLocalAuthKey(home)).toEqual({ apiKey: null, label: null });
  });

  it("resolves deduplicated multi-account pool and respects disabled fingerprints", () => {
    const home = makeTempDir();
    const authDir = join(home, ".commandcode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, "auth.json"),
      JSON.stringify({ apiKey: "user_local_key", userName: "localUser" }),
    );

    const pool = resolveCommandCodeAccountPool({
      envVars: {
        COMMANDCODE_ACCOUNTS: JSON.stringify([
          { id: "a1", label: "Primary", apiKey: "user_gui_1", enabled: true },
          {
            id: "a2",
            label: "Disabled",
            apiKey: "user_gui_disabled",
            enabled: false,
          },
        ]),
        COMMANDCODE_API_KEYS: "user_gui_1, user_extra_2",
      },
      homeDir: home,
    });

    // `~/.commandcode/auth.json` is not a pool source: that key belongs to one
    // machine and reaches the list only when the machine imports it.
    expect(pool.accounts.map((a) => [a.label, a.apiKey, a.source])).toEqual([
      ["Primary", "user_gui_1", "gui"],
      ["Env Key #2", "user_extra_2", "env"],
    ]);
    // It is still reported, because the settings row has to offer it.
    expect(pool.localAuth).toMatchObject({ present: true, label: "localUser" });
    expect(maskApiKey("user_1234567890abcd")).toBe("user_1...abcd");
  });

  it("selects failover vs round-robin accounts and cools down failed accounts", () => {
    const dir = makeTempDir();
    const store = new AccountStateStore(join(dir, "account-state.json"));
    const accounts = [
      {
        id: "1",
        fingerprint: fingerprintKey("k1"),
        label: "A1",
        apiKey: "k1",
        source: "gui" as const,
        enabled: true,
        order: 0,
      },
      {
        id: "2",
        fingerprint: fingerprintKey("k2"),
        label: "A2",
        apiKey: "k2",
        source: "gui" as const,
        enabled: true,
        order: 1,
      },
      {
        id: "3",
        fingerprint: fingerprintKey("k3"),
        label: "A3",
        apiKey: "k3",
        source: "gui" as const,
        enabled: true,
        order: 2,
      },
    ];

    const now = 1_000_000;
    expect(
      store
        .selectCandidates(accounts, "failover", now)
        .candidates.map((c) => c.id),
    ).toEqual(["1", "2", "3"]);

    store.markFailure(
      accounts[0]!.fingerprint,
      { category: "rate-limit", message: "429", retryAfterMs: 30_000 },
      now,
    );
    expect(
      store
        .selectCandidates(accounts, "failover", now + 5_000)
        .candidates.map((c) => c.id),
    ).toEqual(["2", "3"]);

    // After cooldown expires, priority returns to A1 in failover mode.
    expect(
      store.selectCandidates(accounts, "failover", now + 35_000).candidates[0]
        ?.id,
    ).toBe("1");

    // Round-robin rotates across healthy accounts.
    expect(
      store.selectCandidates(accounts, "round-robin", now + 35_000)
        .candidates[0]?.id,
    ).toBe("1");
    expect(
      store.selectCandidates(accounts, "round-robin", now + 35_000)
        .candidates[0]?.id,
    ).toBe("2");
    expect(
      store.selectCandidates(accounts, "round-robin", now + 35_000)
        .candidates[0]?.id,
    ).toBe("3");

    expect(parseRetryAfterMs("45", "")).toBe(45_000);
  });

  it("reports an all-cooling-down pool instead of dispatching a known-failing account", () => {
    const dir = makeTempDir();
    const store = new AccountStateStore(join(dir, "account-state.json"));
    const accounts = [
      {
        id: "1",
        fingerprint: fingerprintKey("k1"),
        label: "A1",
        apiKey: "k1",
        source: "gui" as const,
        enabled: true,
        order: 0,
      },
      {
        id: "2",
        fingerprint: fingerprintKey("k2"),
        label: "A2",
        apiKey: "k2",
        source: "gui" as const,
        enabled: true,
        order: 1,
      },
    ];
    const now = 2_000_000;
    for (const account of accounts) {
      store.markFailure(
        account.fingerprint,
        { category: "rate-limit", message: "429", retryAfterMs: 30_000 },
        now,
      );
    }
    const selection = store.selectCandidates(accounts, "failover", now + 1_000);
    expect(selection.candidates).toEqual([]);
    expect(selection.allCoolingDown).toBe(true);
  });

  it("keeps round-robin turns stable when an account enters cooldown", () => {
    const dir = makeTempDir();
    const store = new AccountStateStore(join(dir, "account-state.json"));
    const accounts = [
      {
        id: "1",
        fingerprint: fingerprintKey("k1"),
        label: "A1",
        apiKey: "k1",
        source: "gui" as const,
        enabled: true,
        order: 0,
      },
      {
        id: "2",
        fingerprint: fingerprintKey("k2"),
        label: "A2",
        apiKey: "k2",
        source: "gui" as const,
        enabled: true,
        order: 1,
      },
      {
        id: "3",
        fingerprint: fingerprintKey("k3"),
        label: "A3",
        apiKey: "k3",
        source: "gui" as const,
        enabled: true,
        order: 2,
      },
    ];
    const now = 3_000_000;
    expect(
      store
        .selectCandidates(accounts, "round-robin", now)
        .candidates.map((c) => c.id),
    ).toEqual(["1", "2", "3"]);
    expect(
      store
        .selectCandidates(accounts, "round-robin", now)
        .candidates.map((c) => c.id),
    ).toEqual(["2", "3", "1"]);
    // A1 cools down; the rotation must continue over the full account order
    // instead of shifting whose turn is next (cursor is at 2 here).
    store.markFailure(
      accounts[0]!.fingerprint,
      { category: "rate-limit", message: "429", retryAfterMs: 60_000 },
      now,
    );
    expect(
      store
        .selectCandidates(accounts, "round-robin", now)
        .candidates.map((c) => c.id),
    ).toEqual(["3", "2"]);
    expect(
      store
        .selectCandidates(accounts, "round-robin", now)
        .candidates.map((c) => c.id),
    ).toEqual(["2", "3"]);
  });

  it("manages GUI accounts via server RPC without leaking raw keys", async () => {
    const host = createFakePluginHost({ pluginId: "commandcode-api" });
    await plugin(host.bb);

    const added1 = (await host.harness.callRpc("accounts_add", {
      label: "Main",
      apiKey: "user_secret_alpha_1111",
    })) as AccountsStatePayload;
    expect(added1.accounts.some((a) => a.label === "Main")).toBe(true);
    expect(JSON.stringify(added1)).not.toContain("user_secret_alpha_1111");

    const added2 = (await host.harness.callRpc("accounts_add", {
      label: "Backup",
      apiKey: "user_secret_beta_2222",
    })) as AccountsStatePayload;
    const main = added2.accounts.find((a) => a.label === "Main")!;
    const backup = added2.accounts.find((a) => a.label === "Backup")!;
    expect(main.keyPreview).toBe("user_s...1111");

    const reordered = (await host.harness.callRpc("accounts_reorder", {
      ids: [backup.id, main.id],
    })) as AccountsStatePayload;
    const guiOrder = reordered.accounts
      .filter((a) => a.editable)
      .map((a) => a.label);
    expect(guiOrder).toEqual(["Backup", "Main"]);

    const disabled = (await host.harness.callRpc("accounts_update", {
      id: backup.id,
      enabled: false,
    })) as AccountsStatePayload;
    expect(disabled.accounts.find((a) => a.id === backup.id)?.status).toBe(
      "disabled",
    );

    const updatedStrategy = (await host.harness.callRpc(
      "accounts_set_strategy",
      { strategy: "round-robin" },
    )) as AccountsStatePayload;
    expect(updatedStrategy.strategy).toBe("round-robin");

    const updatedVision = (await host.harness.callRpc(
      "accounts_set_vision_model",
      { visionModel: "claude-haiku-5-5" },
    )) as AccountsStatePayload;
    expect(updatedVision.visionModel).toBe("claude-haiku-5-5");

    const updatedAdv = (await host.harness.callRpc("accounts_set_advanced", {
      http1: false,
      maxTurns: 120,
    })) as AccountsStatePayload;
    expect(updatedAdv.http1).toBe(false);
    expect(updatedAdv.maxTurns).toBe(120);

    await host.harness.lifecycle.dispose();
  });

  it("uses same-as-text as default vision mode and calculates monthly plan caps", () => {
    expect(getPlanMonthlyCapUsd("individual-go")).toBe(10);
    expect(getPlanMonthlyCapUsd("individual-goat")).toBe(70);
    expect(getPlanMonthlyCapUsd("individual-pro")).toBe(30);
    expect(getPlanMonthlyCapUsd("individual-max")).toBe(150);

    const multimodalMain = {
      id: "claude-sonnet-5-5",
      displayName: "Claude Sonnet 5.5",
      description: "",
      contextWindow: 1_000_000,
      efforts: ["low", "high"] as const,
      defaultEffort: "high" as const,
      imageInput: true,
      isDefault: false,
      minimumPlan: "individual-goat",
      minimumPlanLabel: "GOAT",
    };
    const textOnlyMain = {
      ...multimodalMain,
      id: "deepseek/deepseek-v4-pro",
      imageInput: false,
    };
    const flash = { ...multimodalMain, id: "deepseek/deepseek-v4.1-flash" };

    expect(
      pickBestVisionModel({
        models: [flash, multimodalMain],
        configuredVisionModel: "same",
        mainModel: multimodalMain,
      })?.id,
    ).toBe("claude-sonnet-5-5");
    expect(
      pickBestVisionModel({
        models: [flash],
        configuredVisionModel: "same",
        mainModel: textOnlyMain,
      }),
    ).toBeNull();
    expect(
      pickBestVisionModel({
        models: [flash],
        configuredVisionModel: "auto",
        mainModel: textOnlyMain,
      })?.id,
    ).toBe("deepseek/deepseek-v4.1-flash");
  });

  it("auto-detects plans, prioritizes matching plan accounts, and routes text-only images to vision model", async () => {
    expect(getPlanRank("individual-go")).toBe(1);
    expect(getPlanRank("individual-goat")).toBe(2);
    expect(formatPlanLabel("individual-goat")).toBe("GOAT");
    expect(
      canPlanAccessModel({
        accountPlanId: "individual-go",
        modelMinimumPlan: "individual-goat",
      }),
    ).toBe(false);
    expect(
      canPlanAccessModel({
        accountPlanId: "individual-goat",
        modelMinimumPlan: "individual-goat",
      }),
    ).toBe(true);
    expect(
      canPlanAccessModel({
        accountPlanId: "individual-go",
        hasExtraCredits: true,
        modelMinimumPlan: "individual-max",
      }),
    ).toBe(true);

    const dir = makeTempDir();
    const imgPath = join(dir, "screenshot.png");
    writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const seenRequests: Array<{
      key: string;
      model: string;
      hasImageBlock: boolean;
      promptText: string;
    }> = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const auth = String(req.headers.authorization ?? "");
      if (req.url?.startsWith("/provider/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                id: "deepseek/deepseek-v4-pro",
                name: "DeepSeek V4 Pro",
                context_length: 1000000,
                inputModalities: ["text"],
                reasoningEfforts: ["low", "high", "max"],
                minimumPlan: "individual-go",
                display: { label: "DeepSeek V4 Pro" },
              },
              {
                id: "claude-haiku-5-5",
                name: "Claude Haiku 5.5",
                context_length: 1000000,
                inputModalities: ["text", "image"],
                reasoningEfforts: ["low", "high"],
                minimumPlan: "individual-goat",
                display: { label: "Claude Haiku 5.5" },
              },
            ],
          }),
        );
        return;
      }
      if (req.url?.startsWith("/v1/whoami")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            user: {
              email: auth.includes("goat") ? "goat@test" : "go@test",
              userName: "u",
            },
          }),
        );
        return;
      }
      if (req.url?.startsWith("/v1/billing/subscriptions")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              planId: auth.includes("goat")
                ? "individual-goat"
                : "individual-go",
              status: "active",
            },
          }),
        );
        return;
      }
      if (req.url?.startsWith("/v1/billing/credits")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ credits: { purchasedCredits: 0, freeCredits: 0 } }),
        );
        return;
      }

      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          params: {
            model: string;
            messages: Array<{ role: string; content: unknown }>;
          };
        };
        const msgContent = body.params.messages[0]?.content;
        const hasImageBlock =
          Array.isArray(msgContent) &&
          msgContent.some((b) => (b as { type?: string }).type === "image");
        const promptText =
          typeof msgContent === "string"
            ? msgContent
            : Array.isArray(msgContent)
              ? msgContent
                  .map((b) => (b as { text?: string }).text ?? "")
                  .join("\n")
              : "";
        seenRequests.push({
          key: auth,
          model: body.params.model,
          hasImageBlock,
          promptText,
        });

        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(JSON.stringify({ type: "text-start" }) + "\n");
        res.write(
          JSON.stringify({
            type: "text-delta",
            text:
              body.params.model === "claude-haiku-5-5"
                ? "Detected login screen PNG"
                : "Fixed based on screenshot",
          }) + "\n",
        );
        res.write(JSON.stringify({ type: "text-end" }) + "\n");
        res.write(
          JSON.stringify({ type: "finish", finishReason: "stop" }) + "\n",
        );
        res.end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address() as { port: number };
    const baseURL = `http://127.0.0.1:${addr.port}`;

    try {
      const accountStore = new AccountStateStore(
        join(dir, "account-state.json"),
      );
      const session: LiveThreadSession = {
        threadId: "thr_vision",
        providerThreadId: "ccapi_vision",
        cwd: dir,
        options: {
          model: "deepseek/deepseek-v4-pro",
          reasoningLevel: "low",
          permissionMode: "auto",
          approvalReviewer: "automatic",
          permissionEscalation: "deny",
          permissionScope: "workspace",
          envVars: {
            COMMANDCODE_ACCOUNTS: JSON.stringify([
              { id: "a_go", label: "GoKey", apiKey: "key_go", enabled: true },
              {
                id: "a_goat",
                label: "GoatKey",
                apiKey: "key_goat",
                enabled: true,
              },
            ]),
          },
          providerOptions: {
            baseURL,
            http1: true,
            visionModel: "claude-haiku-5-5",
          },
        },
        dynamicTools: [],
        disallowedTools: new Set(),
        messages: [],
        totalUsage: {
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 0,
        },
        activeAbort: null,
        running: false,
        queuedSteers: [],
        discarded: false,
      };

      const deltas: unknown[] = [];
      await runAgentTurn({
        session,
        input: [
          { type: "text", text: "What does this say?", mentions: [] },
          { type: "localImage", path: imgPath },
        ],
        options: session.options,
        store: new ThreadSessionStore(dir),
        toolCallTracker: {
          forwardToolCall: async () => ({ content: "", isError: false }),
          handleToolCallResponse: () => false,
          resolvePendingToolCalls: () => {},
        },
        emit: (_tid, d) => deltas.push(...d),
        accountStore,
      });

      // Vision step should route directly to key_goat (since claude-haiku-5-5 needs GOAT) with image block,
      // and main text-only step should receive the described image text!
      expect(seenRequests.length).toBe(2);
      expect(seenRequests[0]).toMatchObject({
        key: "Bearer key_goat",
        model: "claude-haiku-5-5",
        hasImageBlock: true,
      });
      expect(seenRequests[1]?.model).toBe("deepseek/deepseek-v4-pro");
      expect(seenRequests[1]?.hasImageBlock).toBe(false);
      expect(seenRequests[1]?.promptText).toContain(
        "Detected login screen PNG",
      );
      expect(
        accountStore.getPlanInfo(fingerprintKey("key_goat"))?.planLabel,
      ).toBe("GOAT");
    } finally {
      server.close();
    }
  });

  it("automatically switches to next account on 429 during runAgentTurn", async () => {
    const dir = makeTempDir();
    const seenKeys: string[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url?.startsWith("/provider/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.url !== "/v1/generate") {
        res.writeHead(404);
        res.end();
        return;
      }
      const auth = String(req.headers.authorization ?? "");
      seenKeys.push(auth);
      req.resume();
      req.on("end", () => {
        if (auth === "Bearer key_first") {
          res.writeHead(429, {
            "content-type": "application/json",
            "retry-after": "60",
          });
          res.end(
            JSON.stringify({
              error: { message: "RATE_LIMITED", code: "RATE_LIMITED" },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(JSON.stringify({ type: "text-start" }) + "\n");
        res.write(
          JSON.stringify({ type: "text-delta", text: "ok from backup" }) + "\n",
        );
        res.write(JSON.stringify({ type: "text-end" }) + "\n");
        res.write(
          JSON.stringify({ type: "finish", finishReason: "stop" }) + "\n",
        );
        res.end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address() as { port: number };
    const baseURL = `http://127.0.0.1:${addr.port}`;

    try {
      const accountStore = new AccountStateStore(
        join(dir, "account-state.json"),
      );
      const session: LiveThreadSession = {
        threadId: "thr_failover",
        providerThreadId: "ccapi_failover",
        cwd: dir,
        options: {
          model: "deepseek/deepseek-v4.1-flash",
          reasoningLevel: "low",
          permissionMode: "auto",
          approvalReviewer: "automatic",
          permissionEscalation: "deny",
          permissionScope: "workspace",
          envVars: {
            COMMANDCODE_ACCOUNTS: JSON.stringify([
              { id: "a1", label: "First", apiKey: "key_first", enabled: true },
              {
                id: "a2",
                label: "Second",
                apiKey: "key_second",
                enabled: true,
              },
            ]),
          },
          providerOptions: { baseURL, http1: true },
        },
        dynamicTools: [],
        disallowedTools: new Set(),
        messages: [],
        totalUsage: {
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 0,
        },
        activeAbort: null,
        running: false,
        queuedSteers: [],
        discarded: false,
      };

      const deltas: unknown[] = [];
      const switches: Array<{ fromLabel: string; toLabel: string }> = [];
      await runAgentTurn({
        session,
        input: [{ type: "text", text: "hi", mentions: [] }],
        options: session.options,
        store: new ThreadSessionStore(dir),
        toolCallTracker: {
          forwardToolCall: async () => ({ content: "", isError: false }),
          handleToolCallResponse: () => false,
          resolvePendingToolCalls: () => {},
        },
        emit: (_tid, d) => deltas.push(...d),
        accountStore,
        onAccountSwitch: (info) =>
          switches.push({ fromLabel: info.fromLabel, toLabel: info.toLabel }),
      });

      expect(seenKeys).toEqual(["Bearer key_first", "Bearer key_second"]);
      expect(switches).toEqual([{ fromLabel: "First", toLabel: "Second" }]);
      expect(
        deltas.some(
          (d) =>
            (d as { kind?: string }).kind === "turn.boundary" &&
            (d as { status?: string }).status === "completed",
        ),
      ).toBe(true);
      expect(accountStore.getActiveFingerprint()).toBe(
        fingerprintKey("key_second"),
      );
    } finally {
      server.close();
    }
  });

  it("formats 5h, Weekly, and Monthly usage windows conforming to BB provider/usage schema", async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url?.startsWith("/v1/whoami")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            user: { email: "dev@example.com", userName: "dev" },
            org: { id: "org_1" },
          }),
        );
        return;
      }
      if (req.url?.startsWith("/v1/billing/subscriptions")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              planId: "individual-goat",
              status: "active",
              currentPeriodEnd: "2026-12-31T23:59:59.000Z",
            },
          }),
        );
        return;
      }
      if (req.url?.startsWith("/v1/billing/credits")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            credits: {
              purchasedCredits: 0,
              freeCredits: 0,
              monthlyCredits: 36.42,
            },
            windowLimits: {
              fiveHour: {
                used: 0.81,
                cap: 14,
                resetsAt: "2026-12-08T06:00:00.000Z",
              },
              weekly: {
                used: 2.12,
                cap: 35,
                resetsAt: "2026-12-14T00:00:00.000Z",
              },
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address() as { port: number };
    const baseURL = `http://127.0.0.1:${addr.port}`;

    try {
      const detected = await detectAccountPlan({
        fingerprint: "fp_goat",
        apiKey: "user_goat_test",
        baseURL,
        http1: true,
      });
      expect(detected.unauthorized).toBe(false);
      expect(detected.plan).not.toBeNull();

      const windows = buildProviderUsageWindows(detected.plan!);
      expect(windows).toEqual([
        {
          label: "5h",
          usedPercent: 5.8,
          resetsAt: "2026-12-08T06:00:00.000Z",
          cost: { usedUsdCents: 81, limitUsdCents: 1400 },
        },
        {
          label: "Weekly",
          usedPercent: 6.1,
          resetsAt: "2026-12-14T00:00:00.000Z",
          cost: { usedUsdCents: 212, limitUsdCents: 3500 },
        },
        {
          label: "Monthly",
          usedPercent: 48,
          resetsAt: "2026-12-31T23:59:59.000Z",
          cost: { usedUsdCents: 3358, limitUsdCents: 7000 },
        },
      ]);

      const okResult = formatUsageResult({
        accountCount: 1,
        activeLabel: "Main",
        activePlan: detected.plan!,
      });
      expect(providerUsageResultSchema.safeParse(okResult).success).toBe(true);
      expect(okResult).toMatchObject({
        supported: true,
        usage: {
          status: "ok",
          accountEmail: "dev@example.com",
          planLabel: "GOAT",
        },
      });

      const unauthResult = formatUsageResult({
        accountCount: 0,
        activeLabel: null,
        activePlan: undefined,
      });
      expect(providerUsageResultSchema.safeParse(unauthResult).success).toBe(
        true,
      );
      expect(unauthResult).toEqual({
        supported: true,
        usage: { status: "unauthenticated" },
      });

      const errResult = formatUsageResult({
        accountCount: 1,
        activeLabel: "Main",
        activePlan: undefined,
      });
      expect(providerUsageResultSchema.safeParse(errResult).success).toBe(true);
      expect(errResult).toMatchObject({
        supported: true,
        usage: { status: "error" },
      });

      const v1Windows = buildUsageV1Windows(detected.plan!);
      expect(v1Windows).toEqual([
        {
          kind: "five-hour",
          id: "five-hour",
          label: "5h",
          usedPercent: 5.8,
          resetsAt: "2026-12-08T06:00:00.000Z",
          model: null,
          cost: { usedUsdCents: 81, limitUsdCents: 1400 },
        },
        {
          kind: "weekly",
          id: "weekly",
          label: "Weekly",
          usedPercent: 6.1,
          resetsAt: "2026-12-14T00:00:00.000Z",
          model: null,
          cost: { usedUsdCents: 212, limitUsdCents: 3500 },
        },
        {
          kind: "custom",
          id: "monthly",
          label: "Monthly",
          usedPercent: 48,
          resetsAt: "2026-12-31T23:59:59.000Z",
          model: null,
          cost: { usedUsdCents: 3358, limitUsdCents: 7000 },
        },
      ]);

      const v1Ok = formatUsageV1Resource({
        status: "ok",
        accountLabel: "Main",
        plan: detected.plan!,
      });
      expect(
        providerUsageV1RpcContract[
          "provider-usage.v1.getResource"
        ].output.safeParse(v1Ok).success,
      ).toBe(true);
    } finally {
      server.close();
    }
  });

  it("exposes discoverable provider-usage.v1.listResources and getResource RPC endpoints", async () => {
    const host = createFakePluginHost({ pluginId: "commandcode-api" });
    await plugin(host.bb);

    await host.harness.callRpc("accounts_add", {
      label: "Primary",
      apiKey: "user_usage_v1_secret_9999",
    });

    const listRes = (await host.harness.callRpc(
      "provider-usage.v1.listResources",
      {},
    )) as {
      label?: string;
      resources: Array<{
        id: string;
        providerId: string;
        label: string;
        scope: { kind: string };
      }>;
    };
    expect(listRes.label).toBe("Command Code API");
    expect(listRes.resources.length).toBe(1);
    expect(listRes.resources[0]).toMatchObject({
      providerId: "commandcode-api",
      label: "Primary",
      scope: { kind: "shared" },
    });

    const missingRes = (await host.harness.callRpc(
      "provider-usage.v1.getResource",
      {
        resourceId: "acct:does_not_exist",
        refresh: false,
      },
    )) as { usage: { status: string } };
    expect(missingRes.usage.status).toBe("unauthenticated");

    await host.harness.lifecycle.dispose();
  });
});
