import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const accountStrategySchema = z.enum(["failover", "round-robin"]);
/**
 * Where a pool member came from. `auth-file` is a machine's own
 * `~/.commandcode/auth.json`; it never joins the pool now, so it only appears in
 * rows kept for older payloads.
 */
export const accountSourceSchema = z.enum(["gui", "settings", "env", "auth-file"]);
export const accountStatusKindSchema = z.enum([
  "ready",
  "cooldown",
  "exhausted",
  "unauthorized",
  "disabled",
]);

export const detectedAccountPlanSchema = z.object({
  fingerprint: z.string(),
  planId: z.string().nullable(),
  planLabel: z.string().nullable(),
  subscriptionStatus: z.string().nullable(),
  accountEmail: z.string().nullable(),
  accountHandle: z.string().nullable(),
  hasExtraCredits: z.boolean(),
  fiveHourUsedUsd: z.number().nullable(),
  fiveHourCapUsd: z.number().nullable(),
  fiveHourResetsAt: z.string().nullable().optional(),
  weeklyUsedUsd: z.number().nullable(),
  weeklyCapUsd: z.number().nullable(),
  weeklyResetsAt: z.string().nullable().optional(),
  monthlyUsedUsd: z.number().nullable().default(null),
  monthlyCapUsd: z.number().nullable().default(null),
  monthlyResetsAt: z.string().nullable().optional(),
  checkedAt: z.number(),
});

export const visionModelOptionSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  minimumPlanLabel: z.string().nullable(),
});

export const accountViewSchema = z.object({
  id: z.string(),
  label: z.string(),
  keyPreview: z.string(),
  fingerprint: z.string(),
  source: accountSourceSchema,
  enabled: z.boolean(),
  editable: z.boolean(),
  order: z.number().int().nonnegative(),
  status: accountStatusKindSchema,
  cooldownUntil: z.number().nullable(),
  cooldownReason: z.string().nullable(),
  lastError: z.string().nullable(),
  lastUsedAt: z.number().nullable(),
  lastSuccessAt: z.number().nullable(),
  successCount: z.number().int().nonnegative(),
  switchAwayCount: z.number().int().nonnegative(),
  isCurrentActive: z.boolean(),
  planId: z.string().nullable(),
  planLabel: z.string().nullable(),
  accountEmail: z.string().nullable(),
  accountHandle: z.string().nullable(),
  hasExtraCredits: z.boolean(),
  fiveHourUsedUsd: z.number().nullable(),
  fiveHourCapUsd: z.number().nullable(),
  weeklyUsedUsd: z.number().nullable(),
  weeklyCapUsd: z.number().nullable(),
  monthlyUsedUsd: z.number().nullable(),
  monthlyCapUsd: z.number().nullable(),
});

export type AccountView = z.infer<typeof accountViewSchema>;

/**
 * One machine as the account pool sees it. The account list itself is shared,
 * but the active account, the cooldowns and the `cmd login` file are this
 * host's own state, so each one is reported separately.
 */
export const hostViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  reachable: z.boolean(),
  isPrimary: z.boolean(),
  activeFingerprint: z.string().nullable(),
  activeLabel: z.string().nullable(),
  localAuthPresent: z.boolean(),
  localAuthLabel: z.string().nullable(),
  localAuthKeyPreview: z.string().nullable(),
  /** Shared-list keys that would serve a turn on this machine. */
  readyCount: z.number().int().nonnegative(),
  /** Shared-list keys cooling down on this machine. */
  cooldownCount: z.number().int().nonnegative(),
  updatedAt: z.number().nullable(),
});

export type HostView = z.infer<typeof hostViewSchema>;

export const accountsStatePayloadSchema = z.object({
  accounts: z.array(accountViewSchema),
  strategy: accountStrategySchema,
  visionModel: z.string(),
  visionModelOptions: z.array(visionModelOptionSchema),
  baseURL: z.string(),
  http1: z.boolean(),
  maxTurns: z.number().int().positive(),
  hostConnected: z.boolean(),
  runtimeUpdatedAt: z.number().nullable(),
  /** Every connected host, in the order bb lists them. */
  hosts: z.array(hostViewSchema),
  /** Where `accounts[].status` came from; null when no host answered. */
  stateHost: z.object({ id: z.string(), name: z.string() }).nullable(),
});

export type AccountsStatePayload = z.infer<typeof accountsStatePayloadSchema>;

export const runtimeEntrySchema = z.object({
  fingerprint: z.string(),
  lastUsedAt: z.number().optional(),
  lastSuccessAt: z.number().optional(),
  cooldownUntil: z.number().optional(),
  cooldownReason: z.string().optional(),
  errorCategory: z.string().optional(),
  consecutiveFailures: z.number().int().nonnegative(),
  switchAwayCount: z.number().int().nonnegative(),
  successCount: z.number().int().nonnegative(),
});

export const hostRpcContract = defineRpcContract({
  get_host_status: {
    input: z.object({
      baseURL: z.string().optional(),
      refreshPlans: z.boolean().optional(),
      skipNetwork: z.boolean().optional(),
    }),
    output: z.object({
      localAuth: z.object({
        present: z.boolean(),
        label: z.string().nullable(),
        keyPreview: z.string().nullable(),
        fingerprint: z.string().nullable(),
      }),
      activeFingerprint: z.string().nullable(),
      updatedAt: z.number(),
      entries: z.record(z.string(), runtimeEntrySchema),
      plans: z.record(z.string(), detectedAccountPlanSchema),
    }),
  },
  /**
   * The machine's own `~/.commandcode/auth.json`, for the Settings `This
   * machine` row and for importing that key into the shared list. A machine
   * without the file answers two nulls instead of failing, because "no login"
   * is an answer the screen has to draw.
   */
  read_local_auth: {
    input: z.object({}),
    output: z.object({ apiKey: z.string().nullable(), label: z.string().nullable() }),
  },
  /**
   * The shared account list, pushed to a machine. BB hands a provider process
   * its contributed env once, at start, so a process that was already running
   * when a key was added would keep serving an empty pool: this push is what
   * makes an added or imported key take effect without a restart.
   */
  sync_pool: {
    input: z.object({
      accounts: z.array(
        z.object({ id: z.string(), label: z.string(), apiKey: z.string().min(1) }),
      ),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  reset_cooldowns: {
    input: z.object({
      fingerprint: z.string().optional(),
    }),
    output: z.object({
      ok: z.boolean(),
    }),
  },
  test_account: {
    input: z.object({
      apiKey: z.string().optional(),
      useLocalAuth: z.boolean().optional(),
      baseURL: z.string().optional(),
      http1: z.boolean().optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      status: z.enum(["ready", "rate-limit", "exhausted", "unauthorized", "error"]),
      message: z.string(),
      fingerprint: z.string().nullable(),
      plan: detectedAccountPlanSchema.nullable(),
    }),
  },
});

export const serverRpcContract = defineRpcContract({
  accounts_list: {
    input: z.null(),
    output: accountsStatePayloadSchema,
  },
  accounts_add: {
    input: z.object({
      label: z.string().trim().max(80).optional(),
      apiKey: z.string().trim().min(1).max(2000),
      enabled: z.boolean().optional(),
    }),
    output: accountsStatePayloadSchema,
  },
  accounts_update: {
    input: z.object({
      id: z.string().min(1),
      label: z.string().trim().min(1).max(80).optional(),
      apiKey: z.string().trim().min(1).max(2000).optional(),
      enabled: z.boolean().optional(),
    }),
    output: accountsStatePayloadSchema,
  },
  accounts_remove: {
    input: z.object({
      id: z.string().min(1),
    }),
    output: accountsStatePayloadSchema,
  },
  accounts_reorder: {
    input: z.object({
      ids: z.array(z.string().min(1)).min(1),
    }),
    output: accountsStatePayloadSchema,
  },
  accounts_set_strategy: {
    input: z.object({
      strategy: accountStrategySchema,
    }),
    output: accountsStatePayloadSchema,
  },
  accounts_set_vision_model: {
    input: z.object({
      visionModel: z.string().trim().max(200),
    }),
    output: accountsStatePayloadSchema,
  },
  accounts_set_advanced: {
    input: z.object({
      strategy: accountStrategySchema.optional(),
      baseURL: z.string().trim().min(1).max(500).optional(),
      http1: z.boolean().optional(),
      maxTurns: z.number().int().min(1).max(1000).optional(),
    }),
    output: accountsStatePayloadSchema,
  },
  accounts_reset_cooldowns: {
    input: z.object({
      fingerprint: z.string().optional(),
    }),
    output: accountsStatePayloadSchema,
  },
  accounts_host_state: {
    input: z.object({
      hostId: z.string().trim().min(1),
    }),
    output: accountsStatePayloadSchema,
  },
  /**
   * Copy one machine's `cmd login` key into the shared list. The list is the
   * only place a key is configured now, so the second import of the same file
   * has to succeed without adding a duplicate.
   */
  accounts_import_local: {
    input: z.object({ hostId: z.string() }),
    output: accountsStatePayloadSchema,
  },
  accounts_test: {
    input: z.object({
      id: z.string().optional(),
      apiKey: z.string().trim().min(1).max(2000).optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      status: z.enum(["ready", "rate-limit", "exhausted", "unauthorized", "error"]),
      message: z.string(),
      state: accountsStatePayloadSchema,
    }),
  },
});

const usageV1PlanSchema = z
  .object({
    id: z.string().min(1),
    multiplier: z.number().int().positive().nullable(),
  })
  .strict()
  .nullable();

const usageV1WindowSchema = z
  .object({
    kind: z.enum(["five-hour", "daily", "weekly", "custom"]).default("custom"),
    id: z.string().min(1),
    label: z.string().min(1),
    usedPercent: z.number().min(0),
    resetsAt: z.string().nullable(),
    model: z.string().nullable(),
    cost: z
      .object({
        usedUsdCents: z.number().min(0),
        limitUsdCents: z.number().positive(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export const providerUsageV1RpcContract = defineRpcContract({
  "provider-usage.v1.listResources": {
    input: z.object({}),
    output: z
      .object({
        label: z.string().min(1).optional(),
        resources: z.array(
          z
            .object({
              accountKey: z.string().min(1).nullable(),
              id: z.string().min(1),
              providerId: z.string().min(1),
              label: z.string().min(1),
              scope: z.discriminatedUnion("kind", [
                z.object({ kind: z.literal("shared") }).strict(),
                z
                  .object({
                    kind: z.literal("host"),
                    hostId: z.string().min(1),
                    hostName: z.string().min(1),
                  })
                  .strict(),
              ]),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  "provider-usage.v1.getResource": {
    input: z.object({
      resourceId: z.string().min(1),
      refresh: z.boolean(),
    }),
    output: z
      .object({
        accountKey: z.string().min(1).nullable(),
        observedAt: z.number().int().min(0).nullable(),
        usage: z.discriminatedUnion("status", [
          z
            .object({
              status: z.literal("ok"),
              plan: usageV1PlanSchema,
              accountEmail: z.string().nullable(),
              planLabel: z.string().nullable(),
              windows: z.array(usageV1WindowSchema),
            })
            .strict(),
          z
            .object({
              status: z.literal("not_installed"),
              plan: usageV1PlanSchema,
              accountEmail: z.string().nullable(),
              planLabel: z.string().nullable(),
            })
            .strict(),
          z
            .object({
              status: z.literal("unauthenticated"),
              plan: usageV1PlanSchema,
              accountEmail: z.string().nullable(),
              planLabel: z.string().nullable(),
            })
            .strict(),
          z
            .object({
              status: z.literal("expired"),
              plan: usageV1PlanSchema,
              accountEmail: z.string().nullable(),
              planLabel: z.string().nullable(),
            })
            .strict(),
          z
            .object({
              status: z.literal("error"),
              plan: usageV1PlanSchema,
              accountEmail: z.string().nullable(),
              planLabel: z.string().nullable(),
              message: z.string(),
            })
            .strict(),
        ]),
      })
      .strict(),
  },
});
