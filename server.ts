import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  computeCooldownMs,
  fingerprintKey,
  maskApiKey,
  type AccountStatusKind,
  type AccountStrategy,
} from "./src/account-state.js";
import { PROVIDER_FORK_CAPABILITY, PROVIDER_PERMISSION_MODES } from "./src/capabilities.js";
import {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_TURNS,
  PROVIDER_DISPLAY_NAME,
  PROVIDER_ID,
  SERVER_FALLBACK_MODELS,
} from "./src/constants.js";
import { probeGatewayApiKey } from "./src/gateway.js";
import { listVisionModelOptions } from "./src/models.js";
import {
  detectAccountPlan,
  formatUsageV1Resource,
  isPlanCacheFresh,
  type DetectedAccountPlan,
} from "./src/plan.js";
import {
  hostRpcContract,
  providerUsageV1RpcContract,
  serverRpcContract,
  type AccountView,
  type AccountsStatePayload,
} from "./src/shared-contract.js";

export { serverRpcContract };

interface StoredGuiAccount {
  id: string;
  label: string;
  apiKey: string;
  enabled: boolean;
  createdAt: number;
}

interface StoredAccountsFile {
  version: 1;
  accounts: StoredGuiAccount[];
}

interface StoredPluginConfig {
  strategy: AccountStrategy;
  includeLocalAuth: boolean;
  visionModel: string;
  baseURL: string;
  http1: boolean;
  maxTurns: number;
}

interface HostStatusSnapshot {
  hostConnected: boolean;
  localAuth: {
    present: boolean;
    label: string | null;
    keyPreview: string | null;
    fingerprint: string | null;
  } | null;
  activeFingerprint: string | null;
  updatedAt: number | null;
  entries: Record<
    string,
    {
      fingerprint: string;
      lastUsedAt?: number;
      lastSuccessAt?: number;
      cooldownUntil?: number;
      cooldownReason?: string;
      errorCategory?: string;
      consecutiveFailures: number;
      switchAwayCount: number;
      successCount: number;
    }
  >;
  plans: Record<string, DetectedAccountPlan>;
}

const ACCOUNTS_CHANGED = "accounts-changed";
const CONFIG_KV_KEY = "config";

class ServerAccountStore {
  private readonly filePath: string | null;
  private accounts: StoredGuiAccount[] = [];

  constructor(dirPath: string | null) {
    this.filePath = dirPath ? join(dirPath, "accounts.json") : null;
    this.load();
  }

  private load(): void {
    if (!this.filePath) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<StoredAccountsFile>;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.accounts)) {
        this.accounts = parsed.accounts.filter(
          (a): a is StoredGuiAccount =>
            Boolean(a) &&
            typeof a.id === "string" &&
            typeof a.label === "string" &&
            typeof a.apiKey === "string" &&
            a.apiKey.trim().length > 0,
        );
      }
    } catch {
      // Missing accounts.json starts empty.
    }
  }

  private save(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    const payload: StoredAccountsFile = { version: 1, accounts: this.accounts };
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  list(): readonly StoredGuiAccount[] {
    return this.accounts;
  }

  getById(id: string): StoredGuiAccount | undefined {
    return this.accounts.find((a) => a.id === id);
  }

  add(input: { label?: string; apiKey: string; enabled?: boolean }): StoredGuiAccount {
    const cleanKey = input.apiKey.trim();
    const fp = fingerprintKey(cleanKey);
    if (this.accounts.some((a) => fingerprintKey(a.apiKey) === fp)) {
      throw new Error("This API key is already registered.");
    }
    const label = input.label?.trim() || `Account ${this.accounts.length + 1}`;
    const entry: StoredGuiAccount = {
      id: `acct_${randomUUID().slice(0, 12)}`,
      label,
      apiKey: cleanKey,
      enabled: input.enabled ?? true,
      createdAt: Date.now(),
    };
    this.accounts.push(entry);
    this.save();
    return entry;
  }

  update(input: {
    id: string;
    label?: string;
    apiKey?: string;
    enabled?: boolean;
  }): StoredGuiAccount {
    const idx = this.accounts.findIndex((a) => a.id === input.id);
    if (idx === -1) {
      throw new Error(`Account "${input.id}" not found.`);
    }
    const existing = this.accounts[idx]!;
    const nextKey = input.apiKey !== undefined ? input.apiKey.trim() : existing.apiKey;
    if (input.apiKey !== undefined) {
      const fp = fingerprintKey(nextKey);
      if (this.accounts.some((a) => a.id !== existing.id && fingerprintKey(a.apiKey) === fp)) {
        throw new Error("Another account already uses this API key.");
      }
    }
    const updated: StoredGuiAccount = {
      ...existing,
      label: input.label !== undefined ? input.label.trim() : existing.label,
      apiKey: nextKey,
      enabled: input.enabled !== undefined ? input.enabled : existing.enabled,
    };
    this.accounts[idx] = updated;
    this.save();
    return updated;
  }

  remove(id: string): void {
    const next = this.accounts.filter((a) => a.id !== id);
    if (next.length === this.accounts.length) {
      throw new Error(`Account "${id}" not found.`);
    }
    this.accounts = next;
    this.save();
  }

  reorder(ids: readonly string[]): void {
    const byId = new Map(this.accounts.map((a) => [a.id, a]));
    const reordered: StoredGuiAccount[] = [];
    for (const id of ids) {
      const item = byId.get(id);
      if (item) {
        reordered.push(item);
        byId.delete(id);
      }
    }
    for (const rest of byId.values()) {
      reordered.push(rest);
    }
    this.accounts = reordered;
    this.save();
  }
}

function normalizeStrategy(value: unknown): AccountStrategy {
  return value === "round-robin" ? "round-robin" : "failover";
}

function statusFromEntry(
  enabled: boolean,
  entry: HostStatusSnapshot["entries"][string] | undefined,
  now: number,
): AccountStatusKind {
  if (!enabled) return "disabled";
  if (!entry?.cooldownUntil || entry.cooldownUntil <= now) return "ready";
  if (entry.errorCategory === "unauthorized") return "unauthorized";
  if (entry.errorCategory === "budget-exceeded") return "exhausted";
  return "cooldown";
}

function defaultConfig(): StoredPluginConfig {
  return {
    strategy: "failover",
    includeLocalAuth: true,
    visionModel: "same",
    baseURL: DEFAULT_BASE_URL,
    http1: true,
    maxTurns: DEFAULT_MAX_TURNS,
  };
}

export default async function plugin(bb: BbPluginApi) {
  let config: StoredPluginConfig = defaultConfig();
  try {
    const saved = await bb.storage.kv.get<Partial<StoredPluginConfig>>(CONFIG_KV_KEY);
    if (saved && typeof saved === "object") {
      config = {
        strategy: normalizeStrategy(saved.strategy),
        includeLocalAuth: saved.includeLocalAuth !== false,
        visionModel:
          typeof saved.visionModel === "string" && saved.visionModel.trim()
            ? saved.visionModel.trim()
            : "same",
        baseURL:
          typeof saved.baseURL === "string" && saved.baseURL.trim()
            ? saved.baseURL.trim()
            : DEFAULT_BASE_URL,
        http1: saved.http1 !== false,
        maxTurns:
          typeof saved.maxTurns === "number" && Number.isFinite(saved.maxTurns) && saved.maxTurns >= 1
            ? Math.min(1000, Math.floor(saved.maxTurns))
            : DEFAULT_MAX_TURNS,
      };
    }
  } catch {
    // Use defaults if KV unavailable.
  }

  async function saveConfig(patch: Partial<StoredPluginConfig>): Promise<StoredPluginConfig> {
    config = {
      strategy: patch.strategy !== undefined ? normalizeStrategy(patch.strategy) : config.strategy,
      includeLocalAuth:
        patch.includeLocalAuth !== undefined ? patch.includeLocalAuth : config.includeLocalAuth,
      visionModel:
        patch.visionModel !== undefined
          ? patch.visionModel.trim() || "same"
          : config.visionModel,
      baseURL:
        patch.baseURL !== undefined
          ? patch.baseURL.trim() || DEFAULT_BASE_URL
          : config.baseURL,
      http1: patch.http1 !== undefined ? patch.http1 : config.http1,
      maxTurns:
        patch.maxTurns !== undefined && Number.isFinite(patch.maxTurns) && patch.maxTurns >= 1
          ? Math.min(1000, Math.floor(patch.maxTurns))
          : config.maxTurns,
    };
    try {
      await bb.storage.kv.set(CONFIG_KV_KEY, config);
    } catch {
      // Non-fatal in minimal test harnesses.
    }
    return config;
  }

  let storageDir: string | null = null;
  try {
    storageDir = bb.storage.experimental_directory();
  } catch {
    storageDir = null;
  }
  const accountStore = new ServerAccountStore(storageDir);
  const serverFallbackRuntime = new Map<string, HostStatusSnapshot["entries"][string]>();
  const serverPlanCache = new Map<string, DetectedAccountPlan>();
  const hostClient = bb.hosts.experimental_client({ contract: hostRpcContract });

  async function listConnectedHostIds(): Promise<string[]> {
    try {
      const hosts = await bb.sdk.hosts.list();
      return hosts
        .filter((h) => h.status === "connected" && h.lifecycle.phase === "active")
        .map((h) => h.id);
    } catch {
      return [];
    }
  }

  async function fetchHostSnapshot(
    includeLocalAuth: boolean,
    baseURL: string,
    refreshPlans = false,
  ): Promise<HostStatusSnapshot> {
    const hostIds = await listConnectedHostIds();
    for (const hostId of hostIds) {
      try {
        const res = await hostClient.call(
          "get_host_status",
          { includeLocalAuth, baseURL, refreshPlans },
          { hostId, timeoutMs: 7_000 },
        );
        return {
          hostConnected: true,
          localAuth: res.localAuth,
          activeFingerprint: res.activeFingerprint,
          updatedAt: res.updatedAt,
          entries: res.entries,
          plans: res.plans,
        };
      } catch {
        // Try next connected host if one fails transiently.
      }
    }
    return {
      hostConnected: false,
      localAuth: null,
      activeFingerprint: null,
      updatedAt: null,
      entries: Object.fromEntries(serverFallbackRuntime.entries()),
      plans: Object.fromEntries(serverPlanCache.entries()),
    };
  }

  async function refreshServerKeyPlans(
    keys: Array<{ fingerprint: string; apiKey: string }>,
    baseURL: string,
    http1: boolean,
    existingPlans: Readonly<Record<string, DetectedAccountPlan>>,
    forceRefresh = false,
  ): Promise<void> {
    if (process.env.VITEST) return;
    const now = Date.now();
    const pending = keys.filter((k) => {
      const cached = serverPlanCache.get(k.fingerprint) ?? existingPlans[k.fingerprint];
      return forceRefresh || !isPlanCacheFresh(cached, now);
    });
    if (pending.length === 0) return;

    await Promise.allSettled(
      pending.map(async (k) => {
        const res = await detectAccountPlan({
          fingerprint: k.fingerprint,
          apiKey: k.apiKey,
          baseURL,
          http1,
        });
        if (res.plan) {
          serverPlanCache.set(k.fingerprint, res.plan);
        }
      }),
    );
  }

  async function buildAccountsPayload(opts?: { refreshPlans?: boolean }): Promise<AccountsStatePayload> {
    const hostSnap = await fetchHostSnapshot(
      config.includeLocalAuth,
      config.baseURL,
      opts?.refreshPlans,
    );
    const now = Date.now();

    const serverKeysToCheck: Array<{ fingerprint: string; apiKey: string }> = [];
    for (const acct of accountStore.list()) {
      if (acct.enabled && acct.apiKey.trim()) {
        serverKeysToCheck.push({
          fingerprint: fingerprintKey(acct.apiKey),
          apiKey: acct.apiKey.trim(),
        });
      }
    }
    await refreshServerKeyPlans(
      serverKeysToCheck,
      config.baseURL,
      config.http1,
      hostSnap.plans,
      opts?.refreshPlans,
    );

    const accounts: AccountView[] = [];
    const seen = new Set<string>();
    const disabledFingerprints = new Set<string>();

    const toView = (params: {
      id: string;
      label: string;
      keyPreview: string;
      fingerprint: string;
      source: AccountView["source"];
      enabled: boolean;
      editable: boolean;
    }): AccountView => {
      const entry =
        hostSnap.entries[params.fingerprint] ?? serverFallbackRuntime.get(params.fingerprint);
      const plan = serverPlanCache.get(params.fingerprint) ?? hostSnap.plans[params.fingerprint];
      const status = statusFromEntry(params.enabled, entry, now);
      const isCoolingDown = Boolean(entry?.cooldownUntil && entry.cooldownUntil > now);
      return {
        id: params.id,
        label: params.label,
        keyPreview: params.keyPreview,
        fingerprint: params.fingerprint,
        source: params.source,
        enabled: params.enabled,
        editable: params.editable,
        order: accounts.length,
        status,
        cooldownUntil: isCoolingDown ? (entry?.cooldownUntil ?? null) : null,
        cooldownReason: entry?.cooldownReason ?? null,
        lastError: entry?.cooldownReason ?? null,
        lastUsedAt: entry?.lastUsedAt ?? null,
        lastSuccessAt: entry?.lastSuccessAt ?? null,
        successCount: entry?.successCount ?? 0,
        switchAwayCount: entry?.switchAwayCount ?? 0,
        isCurrentActive: hostSnap.activeFingerprint === params.fingerprint,
        planId: plan?.planId ?? null,
        planLabel: plan?.planLabel ?? null,
        accountEmail: plan?.accountEmail ?? null,
        accountHandle: plan?.accountHandle ?? null,
        hasExtraCredits: plan?.hasExtraCredits ?? false,
        fiveHourUsedUsd: plan?.fiveHourUsedUsd ?? null,
        fiveHourCapUsd: plan?.fiveHourCapUsd ?? null,
        weeklyUsedUsd: plan?.weeklyUsedUsd ?? null,
        weeklyCapUsd: plan?.weeklyCapUsd ?? null,
        monthlyUsedUsd: plan?.monthlyUsedUsd ?? null,
        monthlyCapUsd: plan?.monthlyCapUsd ?? null,
      };
    };

    for (const acct of accountStore.list()) {
      const fp = fingerprintKey(acct.apiKey);
      if (!acct.enabled) disabledFingerprints.add(fp);
      if (seen.has(fp)) continue;
      seen.add(fp);
      accounts.push(
        toView({
          id: acct.id,
          label: acct.label,
          keyPreview: maskApiKey(acct.apiKey),
          fingerprint: fp,
          source: "gui",
          enabled: acct.enabled,
          editable: true,
        }),
      );
    }

    if (config.includeLocalAuth && hostSnap.localAuth?.present && hostSnap.localAuth.fingerprint) {
      const fp = hostSnap.localAuth.fingerprint;
      if (!seen.has(fp)) {
        seen.add(fp);
        accounts.push(
          toView({
            id: `local:${fp}`,
            label: hostSnap.localAuth.label ?? "cmd login",
            keyPreview: hostSnap.localAuth.keyPreview ?? "***",
            fingerprint: fp,
            source: "auth-file",
            enabled: !disabledFingerprints.has(fp),
            editable: false,
          }),
        );
      }
    }

    const activePlans = accounts
      .filter((a) => a.enabled && (a.planId || a.hasExtraCredits))
      .map((a) => ({ planId: a.planId, hasExtraCredits: a.hasExtraCredits }));
    const visionModelOptions = process.env.VITEST
      ? []
      : await listVisionModelOptions({
          baseURL: config.baseURL,
          accountPlans: activePlans,
        }).catch(() => []);

    return {
      accounts,
      strategy: config.strategy,
      includeLocalAuth: config.includeLocalAuth,
      visionModel: config.visionModel,
      visionModelOptions,
      baseURL: config.baseURL,
      http1: config.http1,
      maxTurns: config.maxTurns,
      hostConnected: hostSnap.hostConnected,
      runtimeUpdatedAt: hostSnap.updatedAt,
    };
  }

  bb.providers.register({
    id: PROVIDER_ID,
    displayName: PROVIDER_DISPLAY_NAME,
    icon: "./assets/icon.svg",
    strings: {
      signInHint: "Add an API key in Command Code API settings or run `cmd login`.",
      expiredHint: "Command Code token expired. Update API keys in plugin settings or run `cmd login`.",
      installUrl: "https://github.com/oxonium0215/bb-plugin-commandcode-api",
      iconTint: { light: "#1F2937", dark: "#E5E7EB" },
    },
    experimental_visibility: "always",
    maintenance: { health: true, usage: true, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: PROVIDER_FORK_CAPABILITY,
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: [...PROVIDER_PERMISSION_MODES],
      reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    composerActions: ["plan"],
    models: {
      fallback: [...SERVER_FALLBACK_MODELS],
      scope: "host",
    },
    env: {
      passthrough: [
        "COMMANDCODE_API_KEY",
        "COMMANDCODE_API_KEYS",
        "COMMANDCODE_ACCOUNTS",
        "COMMANDCODE_ACCOUNT_STRATEGY",
        "COMMANDCODE_INCLUDE_LOCAL_AUTH",
        "COMMANDCODE_VISION_MODEL",
        "COMMAND_CODE_API_KEY",
        "COMMAND_CODE_API_KEYS",
      ],
    },
    deriveProviderOptions() {
      return {
        baseURL: config.baseURL,
        http1: config.http1,
        maxTurns: config.maxTurns,
        accountStrategy: config.strategy,
        includeLocalAuth: config.includeLocalAuth,
        visionModel: config.visionModel,
      };
    },
  });

  bb.providers.experimental_contributeEnv(PROVIDER_ID, async () => {
    const guiAccounts = accountStore.list();
    const enabledGui = guiAccounts.filter((a) => a.enabled && a.apiKey.trim().length > 0);
    const disabledFingerprints = guiAccounts
      .filter((a) => !a.enabled)
      .map((a) => fingerprintKey(a.apiKey));

    const envEntries: Array<{ name: string; value: string; reason: string; secret?: boolean }> = [
      {
        name: "COMMANDCODE_ACCOUNT_STRATEGY",
        value: config.strategy,
        reason: "Command Code API account switching strategy",
      },
      {
        name: "COMMANDCODE_INCLUDE_LOCAL_AUTH",
        value: config.includeLocalAuth ? "true" : "false",
        reason: "Include local ~/.commandcode/auth.json",
      },
      {
        name: "COMMANDCODE_VISION_MODEL",
        value: config.visionModel,
        reason: "Command Code API vision model",
      },
    ];

    if (disabledFingerprints.length > 0) {
      envEntries.push({
        name: "COMMANDCODE_DISABLED_FINGERPRINTS",
        value: JSON.stringify(disabledFingerprints),
        reason: "Disabled Command Code API account fingerprints",
      });
    }

    if (enabledGui.length > 0) {
      envEntries.push({
        name: "COMMANDCODE_ACCOUNTS",
        value: JSON.stringify(
          enabledGui.map((a) => ({
            id: a.id,
            label: a.label,
            apiKey: a.apiKey,
            enabled: true,
          })),
        ),
        reason: "Command Code API multi-account pool",
        secret: true,
      });
      envEntries.push({
        name: "COMMANDCODE_API_KEY",
        value: enabledGui[0]!.apiKey,
        reason: "Primary key from Command Code API accounts",
        secret: true,
      });
    }

    return envEntries;
  });

  bb.rpc.register(serverRpcContract, {
    accounts_list: async () => buildAccountsPayload(),
    accounts_add: async (input) => {
      accountStore.add(input);
      bb.realtime.publish(ACCOUNTS_CHANGED, {});
      return buildAccountsPayload();
    },
    accounts_update: async (input) => {
      accountStore.update(input);
      bb.realtime.publish(ACCOUNTS_CHANGED, {});
      return buildAccountsPayload();
    },
    accounts_remove: async (input) => {
      accountStore.remove(input.id);
      bb.realtime.publish(ACCOUNTS_CHANGED, {});
      return buildAccountsPayload();
    },
    accounts_reorder: async (input) => {
      accountStore.reorder(input.ids);
      bb.realtime.publish(ACCOUNTS_CHANGED, {});
      return buildAccountsPayload();
    },
    accounts_set_strategy: async (input) => {
      await saveConfig({
        strategy: input.strategy,
        ...(input.includeLocalAuth !== undefined ? { includeLocalAuth: input.includeLocalAuth } : {}),
      });
      bb.realtime.publish(ACCOUNTS_CHANGED, {});
      return buildAccountsPayload();
    },
    accounts_set_vision_model: async (input) => {
      await saveConfig({ visionModel: input.visionModel || "same" });
      bb.realtime.publish(ACCOUNTS_CHANGED, {});
      return buildAccountsPayload();
    },
    accounts_set_advanced: async (input) => {
      await saveConfig(input);
      bb.realtime.publish(ACCOUNTS_CHANGED, {});
      return buildAccountsPayload();
    },
    accounts_reset_cooldowns: async (input) => {
      if (input.fingerprint) {
        serverFallbackRuntime.delete(input.fingerprint);
      } else {
        serverFallbackRuntime.clear();
      }
      const hostIds = await listConnectedHostIds();
      await Promise.all(
        hostIds.map((hostId) =>
          hostClient
            .call("reset_cooldowns", { fingerprint: input.fingerprint }, { hostId, timeoutMs: 5_000 })
            .catch(() => null),
        ),
      );
      bb.realtime.publish(ACCOUNTS_CHANGED, {});
      return buildAccountsPayload();
    },
    accounts_test: async (input) => {
      let resolvedKey: string | undefined = input.apiKey?.trim();
      let useLocalAuth = false;

      if (!resolvedKey && input.id) {
        if (input.id.startsWith("local:")) {
          useLocalAuth = true;
        } else {
          resolvedKey = accountStore.getById(input.id)?.apiKey;
        }
      }

      if (!resolvedKey && !useLocalAuth) {
        return {
          ok: false,
          status: "unauthorized" as const,
          message: "Account key could not be resolved.",
          state: await buildAccountsPayload(),
        };
      }

      const hostIds = await listConnectedHostIds();
      let testResult: {
        ok: boolean;
        status: "ready" | "rate-limit" | "exhausted" | "unauthorized" | "error";
        message: string;
        fingerprint: string | null;
        plan?: DetectedAccountPlan | null;
      } | null = null;

      for (const hostId of hostIds) {
        try {
          testResult = await hostClient.call(
            "test_account",
            {
              ...(resolvedKey ? { apiKey: resolvedKey } : {}),
              useLocalAuth,
              baseURL: config.baseURL,
              http1: config.http1,
            },
            { hostId, timeoutMs: 20_000 },
          );
          if (testResult.plan) {
            serverPlanCache.set(testResult.plan.fingerprint, testResult.plan);
          }
          break;
        } catch {
          // Try next host or server fallback if raw key is available.
        }
      }

      if (!testResult) {
        if (resolvedKey) {
          const fp = fingerprintKey(resolvedKey);
          const [probe, planOutcome] = await Promise.all([
            probeGatewayApiKey({ apiKey: resolvedKey, baseURL: config.baseURL, http1: config.http1 }),
            process.env.VITEST
              ? Promise.resolve({ plan: null, unauthorized: false })
              : detectAccountPlan({
                  fingerprint: fp,
                  apiKey: resolvedKey,
                  baseURL: config.baseURL,
                  http1: config.http1,
                }).catch(() => ({
                  plan: null,
                  unauthorized: false,
                })),
          ]);
          if (planOutcome.plan) {
            serverPlanCache.set(fp, planOutcome.plan);
          }
          const now = Date.now();
          if (probe.ok) {
            serverFallbackRuntime.set(fp, {
              fingerprint: fp,
              lastUsedAt: now,
              lastSuccessAt: now,
              consecutiveFailures: 0,
              switchAwayCount: 0,
              successCount: (serverFallbackRuntime.get(fp)?.successCount ?? 0) + 1,
            });
          } else {
            const cat =
              probe.status === "unauthorized"
                ? "unauthorized"
                : probe.status === "exhausted"
                  ? "budget-exceeded"
                  : probe.status === "rate-limit"
                    ? "rate-limit"
                    : "unknown";
            const prev = serverFallbackRuntime.get(fp);
            const failures = (prev?.consecutiveFailures ?? 0) + 1;
            serverFallbackRuntime.set(fp, {
              fingerprint: fp,
              lastUsedAt: now,
              cooldownUntil: now + computeCooldownMs(cat, null, failures),
              cooldownReason: probe.message,
              errorCategory: cat,
              consecutiveFailures: failures,
              switchAwayCount: (prev?.switchAwayCount ?? 0) + 1,
              successCount: prev?.successCount ?? 0,
            });
          }
          const planNote = planOutcome.plan?.planLabel ? ` (${planOutcome.plan.planLabel})` : "";
          testResult = {
            ...probe,
            message: probe.ok ? `${probe.message}${planNote}` : probe.message,
            fingerprint: fp,
            plan: planOutcome.plan,
          };
        } else {
          testResult = {
            ok: false,
            status: "error",
            message: "No connected host daemon available to probe local auth.json.",
            fingerprint: null,
          };
        }
      }

      bb.realtime.publish(ACCOUNTS_CHANGED, {});
      return {
        ok: testResult.ok,
        status: testResult.status,
        message: testResult.message,
        state: await buildAccountsPayload(),
      };
    },
  });

  bb.rpc.register(
    providerUsageV1RpcContract,
    {
      "provider-usage.v1.listResources": async () => {
        const enabledGui = accountStore
          .list()
          .filter((a) => a.enabled && a.apiKey.trim().length > 0);
        const guiFingerprints = new Set(enabledGui.map((a) => fingerprintKey(a.apiKey)));
        const disabledFingerprints = new Set(
          accountStore
            .list()
            .filter((a) => !a.enabled && a.apiKey.trim().length > 0)
            .map((a) => fingerprintKey(a.apiKey)),
        );

        const resources: Array<{
          accountKey: string | null;
          id: string;
          providerId: string;
          label: string;
          scope: { kind: "shared" } | { kind: "host"; hostId: string; hostName: string };
        }> = [];

        for (const acct of enabledGui) {
          resources.push({
            accountKey: null,
            id: `acct:${acct.id}`,
            providerId: PROVIDER_ID,
            label: acct.label || PROVIDER_DISPLAY_NAME,
            scope: { kind: "shared" },
          });
        }

        if (config.includeLocalAuth) {
          let hosts: Awaited<ReturnType<typeof bb.sdk.hosts.list>> = [];
          try {
            hosts = await bb.sdk.hosts.list();
          } catch {
            hosts = [];
          }
          const activeHosts = hosts.filter(
            (h) => h.status === "connected" && h.lifecycle.phase === "active",
          );
          for (const h of activeHosts) {
            let localPresent = false;
            let localFp: string | null = null;
            try {
              const snap = await hostClient.call(
                "get_host_status",
                { includeLocalAuth: true, baseURL: config.baseURL, skipNetwork: true },
                { hostId: h.id, timeoutMs: 4_000 },
              );
              localPresent = snap.localAuth.present;
              localFp = snap.localAuth.fingerprint;
            } catch {
              // If host status isn't reachable quickly, still expose when no GUI keys exist.
              localPresent = enabledGui.length === 0;
            }
            const isDuplicateOrDisabled =
              localFp !== null &&
              (guiFingerprints.has(localFp) || disabledFingerprints.has(localFp));
            if ((localPresent && !isDuplicateOrDisabled) || (enabledGui.length === 0 && !isDuplicateOrDisabled)) {
              resources.push({
                accountKey: null,
                id: `host:${h.id}`,
                providerId: PROVIDER_ID,
                label: PROVIDER_DISPLAY_NAME,
                scope: {
                  kind: "host",
                  hostId: h.id,
                  hostName: h.name || h.id,
                },
              });
            }
          }
        }

        return {
          ...(enabledGui.length > 0 ? { label: PROVIDER_DISPLAY_NAME } : {}),
          resources,
        };
      },

      "provider-usage.v1.getResource": async (input) => {
        if (input.resourceId.startsWith("acct:")) {
          const acctId = input.resourceId.slice("acct:".length);
          const acct = accountStore.getById(acctId);
          if (!acct || !acct.enabled || !acct.apiKey.trim()) {
            return formatUsageV1Resource({ status: "unauthenticated" });
          }
          const fp = fingerprintKey(acct.apiKey);
          let plan = serverPlanCache.get(fp);
          if (input.refresh || !isPlanCacheFresh(plan)) {
            const probe = await detectAccountPlan({
              fingerprint: fp,
              apiKey: acct.apiKey,
              baseURL: config.baseURL,
              http1: config.http1,
            }).catch(() => ({ plan: null, unauthorized: false }));
            if (probe.plan) {
              serverPlanCache.set(fp, probe.plan);
              plan = probe.plan;
            } else if (probe.unauthorized && !plan) {
              return formatUsageV1Resource({ status: "unauthenticated" });
            } else if (!plan) {
              return formatUsageV1Resource({
                status: "error",
                accountLabel: acct.label,
              });
            }
          }
          return formatUsageV1Resource({
            status: "ok",
            accountLabel: acct.label,
            plan,
          });
        }

        if (input.resourceId.startsWith("host:")) {
          const hostId = input.resourceId.slice("host:".length);
          try {
            const snap = await hostClient.call(
              "get_host_status",
              {
                includeLocalAuth: config.includeLocalAuth,
                baseURL: config.baseURL,
                refreshPlans: input.refresh,
              },
              { hostId, timeoutMs: 7_000 },
            );
            if (!config.includeLocalAuth || !snap.localAuth.present || !snap.localAuth.fingerprint) {
              return formatUsageV1Resource({ status: "unauthenticated" });
            }
            const plan = snap.plans[snap.localAuth.fingerprint];
            if (!plan) {
              return formatUsageV1Resource({
                status: "error",
                accountLabel: snap.localAuth.label,
              });
            }
            return formatUsageV1Resource({
              status: "ok",
              accountLabel: snap.localAuth.label,
              plan,
            });
          } catch (err) {
            return formatUsageV1Resource({
              status: "error",
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }

        return formatUsageV1Resource({ status: "unauthenticated" });
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Host-local and configured Command Code API account usage owned by commandcode-api.",
    },
  );

  bb.log.info(
    `Registered ${PROVIDER_ID} provider (http1=${config.http1}, accounts=${accountStore.list().length})`,
  );
}
