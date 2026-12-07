import type { ProviderUsageResult, ProviderUsageWindow } from "@get-bb/plugin-sdk/provider-bridge";
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";
import { CC_VERSION, DEFAULT_BASE_URL } from "./constants.js";

export interface DetectedAccountPlan {
  fingerprint: string;
  planId: string | null;
  planLabel: string | null;
  subscriptionStatus: string | null;
  accountEmail: string | null;
  accountHandle: string | null;
  hasExtraCredits: boolean;
  fiveHourUsedUsd: number | null;
  fiveHourCapUsd: number | null;
  fiveHourResetsAt?: string | null;
  weeklyUsedUsd: number | null;
  weeklyCapUsd: number | null;
  weeklyResetsAt?: string | null;
  monthlyUsedUsd: number | null;
  monthlyCapUsd: number | null;
  monthlyResetsAt?: string | null;
  checkedAt: number;
}

const PLAN_RANK: Record<string, number> = {
  free: 0,
  "individual-free": 0,
  go: 1,
  "individual-go": 1,
  "individual-go-v1": 1,
  goat: 2,
  "individual-goat": 2,
  pro: 3,
  "individual-pro": 3,
  "individual-pro-v1": 3,
  "individual-provider": 3,
  "teams-pro": 3,
  max: 4,
  "individual-max": 4,
  ultra: 5,
  "individual-ultra": 5,
};

const PLAN_LABEL: Record<string, string> = {
  free: "Free",
  "individual-free": "Free",
  go: "Go",
  "individual-go": "Go",
  "individual-go-v1": "Go",
  goat: "GOAT",
  "individual-goat": "GOAT",
  pro: "Pro",
  "individual-pro": "Pro",
  "individual-pro-v1": "Pro",
  "individual-provider": "Provider",
  "teams-pro": "Teams Pro",
  max: "Max",
  "individual-max": "Max",
  ultra: "Ultra",
  "individual-ultra": "Ultra",
};

const PLAN_MONTHLY_CAP_USD: Record<string, number> = {
  go: 10,
  "individual-go": 10,
  "individual-go-v1": 10,
  goat: 70,
  "individual-goat": 70,
  pro: 30,
  "individual-pro": 30,
  "individual-pro-v1": 80,
  "individual-provider": 15,
  "teams-pro": 40,
  max: 150,
  "individual-max": 150,
  ultra: 300,
  "individual-ultra": 300,
};

export function getPlanMonthlyCapUsd(planId: string | null | undefined): number | null {
  const key = normalizePlanKey(planId);
  if (!key) return null;
  return key in PLAN_MONTHLY_CAP_USD ? PLAN_MONTHLY_CAP_USD[key]! : null;
}

const PLAN_DETECT_TIMEOUT_MS = 6_000;
const DEFAULT_PLAN_CACHE_TTL_MS = 5 * 60_000;

let planHttp1Agent: Agent | undefined;

function getDispatcher(http1 = true): Dispatcher | undefined {
  if (!http1) return undefined;
  planHttp1Agent ??= new Agent({
    allowH2: false,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 120_000,
  });
  return planHttp1Agent;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function asIsoDateString(v: unknown): string | null {
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    const ms = v > 1e12 ? v : v > 1e9 ? v * 1000 : NaN;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

export function normalizePlanKey(rawPlan: string | null | undefined): string | null {
  if (!rawPlan) return null;
  const normalized = rawPlan.trim().toLowerCase().replace(/_/g, "-");
  if (!normalized) return null;
  if (normalized in PLAN_RANK) return normalized;
  const firstWord = normalized.split(/\s+/)[0]!;
  if (firstWord in PLAN_RANK) return firstWord;
  return normalized;
}

export function getPlanRank(planId: string | null | undefined): number | null {
  const key = normalizePlanKey(planId);
  if (!key) return null;
  if (key in PLAN_RANK) return PLAN_RANK[key]!;
  if (key.includes("ultra")) return 5;
  if (key.includes("max")) return 4;
  if (key.includes("pro") || key.includes("provider")) return 3;
  if (key.includes("goat")) return 2;
  if (key.includes("go")) return 1;
  return null;
}

export function formatPlanLabel(planId: string | null | undefined): string | null {
  const key = normalizePlanKey(planId);
  if (!key) return null;
  if (key in PLAN_LABEL) return PLAN_LABEL[key]!;
  return rawTitleCase(key);
}

function rawTitleCase(value: string): string {
  return value
    .replace(/^individual-/, "")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}

export function canPlanAccessModel(args: {
  accountPlanId?: string | null;
  hasExtraCredits?: boolean;
  modelMinimumPlan?: string | null;
}): boolean {
  if (args.hasExtraCredits) return true;
  const minRank = getPlanRank(args.modelMinimumPlan);
  if (minRank === null) return true;
  const acctRank = getPlanRank(args.accountPlanId);
  if (acctRank === null) {
    // Before a key's plan is known, allow Go tier cleanly.
    return minRank <= 1;
  }
  return acctRank >= minRank;
}

/**
 * Score candidate suitability for a specific model:
 *  2 = detected plan strictly satisfies modelMinimumPlan
 *  1 = extra/purchased credits cover model
 *  0 = plan unknown yet
 * -1 = detected plan is known to be below modelMinimumPlan
 */
export function accountModelFitScore(args: {
  accountPlanId?: string | null;
  hasExtraCredits?: boolean;
  modelMinimumPlan?: string | null;
}): number {
  const minRank = getPlanRank(args.modelMinimumPlan);
  if (minRank === null) return 2;
  const acctRank = getPlanRank(args.accountPlanId);
  if (acctRank === null) return args.hasExtraCredits ? 1 : 0;
  if (acctRank >= minRank) return 2;
  return args.hasExtraCredits ? 1 : -1;
}

async function fetchJsonWithAuth(
  url: string,
  apiKey: string,
  http1 = true,
): Promise<{ status: number; data: unknown }> {
  const res = await undiciFetch(url, {
    method: "GET",
    headers: {
      authorization: `Bearer ${apiKey}`,
      accept: "application/json",
      "x-command-code-version": CC_VERSION,
      "x-cli-environment": "production",
    },
    signal: AbortSignal.timeout(PLAN_DETECT_TIMEOUT_MS),
    dispatcher: getDispatcher(http1),
  });
  if (!res.ok) {
    return { status: res.status, data: null };
  }
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

export async function detectAccountPlan(args: {
  fingerprint: string;
  apiKey: string;
  baseURL?: string;
  http1?: boolean;
}): Promise<{ plan: DetectedAccountPlan | null; unauthorized: boolean }> {
  const cleanBase = (args.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const whoamiRes = await fetchJsonWithAuth(`${cleanBase}/v1/whoami?limits=1`, args.apiKey, args.http1);
  if (whoamiRes.status === 401 || whoamiRes.status === 403) {
    return { plan: null, unauthorized: true };
  }

  const whoami = isRecord(whoamiRes.data) ? whoamiRes.data : null;
  const org = whoami && isRecord(whoami.org) ? whoami.org : null;
  const user = whoami && isRecord(whoami.user) ? whoami.user : null;
  const orgId = asNonEmptyString(org?.id);
  const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";

  const [subRes, creditsRes] = await Promise.all([
    fetchJsonWithAuth(`${cleanBase}/v1/billing/subscriptions${qs}`, args.apiKey, args.http1).catch(() => ({
      status: 0,
      data: null,
    })),
    fetchJsonWithAuth(`${cleanBase}/v1/billing/credits${qs}`, args.apiKey, args.http1).catch(() => ({
      status: 0,
      data: null,
    })),
  ]);

  if (subRes.status === 401 || subRes.status === 403 || creditsRes.status === 401 || creditsRes.status === 403) {
    return { plan: null, unauthorized: true };
  }

  const subEnvelope = isRecord(subRes.data) ? subRes.data : null;
  const subData = subEnvelope && isRecord(subEnvelope.data) ? subEnvelope.data : subEnvelope;
  const creditsEnvelope = isRecord(creditsRes.data) ? creditsRes.data : null;
  const creditsObj = creditsEnvelope && isRecord(creditsEnvelope.credits) ? creditsEnvelope.credits : null;
  const windowLimits =
    creditsEnvelope && isRecord(creditsEnvelope.windowLimits) ? creditsEnvelope.windowLimits : null;
  const fiveHour = windowLimits && isRecord(windowLimits.fiveHour) ? windowLimits.fiveHour : null;
  const weekly = windowLimits && isRecord(windowLimits.weekly) ? windowLimits.weekly : null;

  const rawPlanId =
    asNonEmptyString(subData?.planId) ?? asNonEmptyString(creditsObj?.planId) ?? null;
  const subStatus = asNonEmptyString(subData?.status);
  const purchasedCredits = asNumber(creditsObj?.purchasedCredits) ?? 0;
  const freeCredits = asNumber(creditsObj?.freeCredits) ?? 0;
  const remainingMonthly = asNumber(creditsObj?.monthlyCredits);
  const basePlanCap = subStatus === "active" ? getPlanMonthlyCapUsd(rawPlanId) : null;
  const monthlyCapUsd =
    basePlanCap !== null && remainingMonthly !== null
      ? Math.max(basePlanCap, remainingMonthly)
      : basePlanCap;
  const monthlyUsedUsd =
    monthlyCapUsd !== null && remainingMonthly !== null
      ? Math.max(0, monthlyCapUsd - remainingMonthly)
      : null;

  return {
    unauthorized: false,
    plan: {
      fingerprint: args.fingerprint,
      planId: rawPlanId,
      planLabel: formatPlanLabel(rawPlanId),
      subscriptionStatus: subStatus,
      accountEmail: asNonEmptyString(user?.email),
      accountHandle: asNonEmptyString(org?.login) ?? asNonEmptyString(user?.userName),
      hasExtraCredits: purchasedCredits > 0.001 || freeCredits > 0.001,
      fiveHourUsedUsd: asNumber(fiveHour?.used),
      fiveHourCapUsd: asNumber(fiveHour?.cap),
      fiveHourResetsAt:
        asIsoDateString(fiveHour?.resetsAt) ?? asIsoDateString(fiveHour?.resetAt),
      weeklyUsedUsd: asNumber(weekly?.used),
      weeklyCapUsd: asNumber(weekly?.cap),
      weeklyResetsAt:
        asIsoDateString(weekly?.resetsAt) ?? asIsoDateString(weekly?.resetAt),
      monthlyUsedUsd,
      monthlyCapUsd,
      monthlyResetsAt:
        asIsoDateString(subData?.currentPeriodEnd) ??
        asIsoDateString(subData?.periodEnd) ??
        asIsoDateString(creditsObj?.monthlyResetsAt) ??
        asIsoDateString(creditsObj?.resetsAt),
      checkedAt: Date.now(),
    },
  };
}

export function isPlanCacheFresh(
  cached: DetectedAccountPlan | undefined,
  now = Date.now(),
  maxAgeMs = DEFAULT_PLAN_CACHE_TTL_MS,
): cached is DetectedAccountPlan {
  if (!cached || now - cached.checkedAt >= maxAgeMs) return false;
  if (cached.monthlyCapUsd === undefined) return false;
  if (
    cached.monthlyCapUsd === null &&
    cached.subscriptionStatus === "active" &&
    getPlanMonthlyCapUsd(cached.planId) !== null
  ) {
    return false;
  }
  return true;
}

export type UsageV1WindowKind = "five-hour" | "daily" | "weekly" | "custom";

export interface UsageV1Window {
  kind: UsageV1WindowKind;
  id: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  model: string | null;
  cost: {
    usedUsdCents: number;
    limitUsdCents: number;
  } | null;
}

export type UsageV1ResourceResponse = {
  accountKey: string | null;
  observedAt: number | null;
  usage:
    | {
        status: "ok";
        plan: { id: string; multiplier: number | null } | null;
        accountEmail: string | null;
        planLabel: string | null;
        windows: UsageV1Window[];
      }
    | {
        status: "not_installed" | "unauthenticated" | "expired";
        plan: { id: string; multiplier: number | null } | null;
        accountEmail: string | null;
        planLabel: string | null;
      }
    | {
        status: "error";
        plan: { id: string; multiplier: number | null } | null;
        accountEmail: string | null;
        planLabel: string | null;
        message: string;
      };
};

function computeWindowMetrics(args: {
  usedUsd: number | null;
  capUsd: number | null;
}): {
  usedPercent: number;
  usedUsdCents: number;
  limitUsdCents: number;
} | null {
  if (args.usedUsd === null || args.capUsd === null) return null;
  const used = Math.max(0, args.usedUsd);
  const cap = Math.max(0, args.capUsd);
  const usedPercent =
    cap > 0
      ? Math.min(100, Math.max(0, Math.round((used / cap) * 1000) / 10))
      : used > 0
        ? 100
        : 0;
  return {
    usedPercent,
    usedUsdCents: Math.round(used * 100),
    limitUsdCents: Math.round(cap * 100),
  };
}

function collectPlanWindowSpecs(plan: DetectedAccountPlan): Array<{
  kind: UsageV1WindowKind;
  id: string;
  label: string;
  usedUsd: number | null;
  capUsd: number | null;
  resetsAt?: string | null;
}> {
  return [
    {
      kind: "five-hour",
      id: "five-hour",
      label: "5h",
      usedUsd: plan.fiveHourUsedUsd,
      capUsd: plan.fiveHourCapUsd,
      resetsAt: plan.fiveHourResetsAt,
    },
    {
      kind: "weekly",
      id: "weekly",
      label: "Weekly",
      usedUsd: plan.weeklyUsedUsd,
      capUsd: plan.weeklyCapUsd,
      resetsAt: plan.weeklyResetsAt,
    },
    {
      kind: "custom",
      id: "monthly",
      label: "Monthly",
      usedUsd: plan.monthlyUsedUsd,
      capUsd: plan.monthlyCapUsd,
      resetsAt: plan.monthlyResetsAt,
    },
  ];
}

/**
 * Convert a detected Command Code plan snapshot into BB `provider/usage` windows.
 */
export function buildProviderUsageWindows(plan: DetectedAccountPlan): ProviderUsageWindow[] {
  const out: ProviderUsageWindow[] = [];
  for (const spec of collectPlanWindowSpecs(plan)) {
    const m = computeWindowMetrics(spec);
    if (!m) continue;
    out.push({
      label: spec.label,
      usedPercent: m.usedPercent,
      resetsAt: spec.resetsAt ?? null,
      cost: {
        usedUsdCents: m.usedUsdCents,
        limitUsdCents: m.limitUsdCents,
      },
    });
  }
  return out;
}

/**
 * Convert a detected Command Code plan snapshot into `provider-usage.v1` windows.
 */
export function buildUsageV1Windows(plan: DetectedAccountPlan): UsageV1Window[] {
  const out: UsageV1Window[] = [];
  for (const spec of collectPlanWindowSpecs(plan)) {
    const m = computeWindowMetrics(spec);
    if (!m) continue;
    out.push({
      kind: spec.kind,
      id: spec.id,
      label: spec.label,
      usedPercent: m.usedPercent,
      resetsAt: spec.resetsAt ?? null,
      model: null,
      cost:
        m.limitUsdCents > 0
          ? { usedUsdCents: m.usedUsdCents, limitUsdCents: m.limitUsdCents }
          : null,
    });
  }
  return out;
}

export function formatUsageV1Resource(args: {
  status: "ok" | "unauthenticated" | "error";
  accountLabel?: string | null;
  plan?: DetectedAccountPlan | undefined;
  message?: string;
}): UsageV1ResourceResponse {
  if (args.status === "unauthenticated") {
    return {
      accountKey: null,
      observedAt: Date.now(),
      usage: {
        status: "unauthenticated",
        plan: null,
        accountEmail: null,
        planLabel: null,
      },
    };
  }
  if (args.status === "error" || !args.plan) {
    return {
      accountKey: null,
      observedAt: Date.now(),
      usage: {
        status: "error",
        plan: null,
        accountEmail: args.plan?.accountEmail ?? args.accountLabel ?? null,
        planLabel: args.plan?.planLabel ?? null,
        message: args.message ?? "Failed to fetch Command Code account usage.",
      },
    };
  }
  return {
    accountKey: null,
    observedAt: Math.max(0, Math.floor(args.plan.checkedAt)),
    usage: {
      status: "ok",
      plan: null,
      accountEmail: args.plan.accountEmail ?? args.accountLabel ?? null,
      planLabel: args.plan.planLabel ?? null,
      windows: buildUsageV1Windows(args.plan),
    },
  };
}

export function formatUsageResult(args: {
  accountCount: number;
  activeLabel: string | null;
  activePlan: DetectedAccountPlan | undefined;
  unauthorized?: boolean;
}): ProviderUsageResult {
  if (args.accountCount === 0 || args.unauthorized) {
    return { supported: true, usage: { status: "unauthenticated" } };
  }
  if (!args.activePlan) {
    return {
      supported: true,
      usage: {
        status: "error",
        accountEmail: args.activeLabel,
        planLabel: null,
        message: "Failed to fetch Command Code account usage.",
      },
    };
  }
  const windows = buildProviderUsageWindows(args.activePlan);
  const planLabel =
    args.accountCount > 1
      ? [args.activePlan.planLabel, args.activeLabel].filter(Boolean).join(" · ") || null
      : args.activePlan.planLabel ?? null;
  return {
    supported: true,
    usage: {
      status: "ok",
      accountEmail: args.activePlan.accountEmail ?? args.activeLabel ?? null,
      planLabel,
      windows,
    },
  };
}
