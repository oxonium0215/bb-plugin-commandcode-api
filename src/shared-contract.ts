import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const accountStrategySchema = z.enum(["failover", "round-robin"]);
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
  weeklyUsedUsd: z.number().nullable(),
  weeklyCapUsd: z.number().nullable(),
  monthlyUsedUsd: z.number().nullable().default(null),
  monthlyCapUsd: z.number().nullable().default(null),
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

export const accountsStatePayloadSchema = z.object({
  accounts: z.array(accountViewSchema),
  strategy: accountStrategySchema,
  includeLocalAuth: z.boolean(),
  visionModel: z.string(),
  visionModelOptions: z.array(visionModelOptionSchema),
  baseURL: z.string(),
  http1: z.boolean(),
  maxTurns: z.number().int().positive(),
  hostConnected: z.boolean(),
  runtimeUpdatedAt: z.number().nullable(),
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
      includeLocalAuth: z.boolean().optional(),
      baseURL: z.string().optional(),
      refreshPlans: z.boolean().optional(),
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
      includeLocalAuth: z.boolean().optional(),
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
      includeLocalAuth: z.boolean().optional(),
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
