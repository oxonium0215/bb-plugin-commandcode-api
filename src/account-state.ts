import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describeError, logWarn } from "./log.js";
import {
  accountModelFitScore,
  detectAccountPlan,
  isPlanCacheFresh,
  type DetectedAccountPlan,
} from "./plan.js";

export type AccountSource = "gui" | "settings" | "env" | "auth-file";
export type AccountStrategy = "failover" | "round-robin";

export interface AccountCandidate {
  id: string;
  fingerprint: string;
  label: string;
  apiKey: string;
  source: AccountSource;
  enabled: boolean;
  order: number;
}

export interface AccountRuntimeEntry {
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

export interface PersistedAccountRuntimeState {
  version: 1;
  roundRobinCursor: number;
  activeFingerprint: string | null;
  updatedAt: number;
  entries: Record<string, AccountRuntimeEntry>;
  plans?: Record<string, DetectedAccountPlan>;
}

export type AccountStatusKind =
  | "ready"
  | "cooldown"
  | "exhausted"
  | "unauthorized"
  | "disabled";

export interface AccountRuntimeSummary {
  status: AccountStatusKind;
  cooldownUntil: number | null;
  cooldownReason: string | null;
  lastError: string | null;
  lastUsedAt: number | null;
  lastSuccessAt: number | null;
  successCount: number;
  switchAwayCount: number;
  isCurrentActive: boolean;
}

const MIN_COOLDOWN_MS = 3_000;
const MAX_COOLDOWN_MS = 24 * 60 * 60_000;

export function fingerprintKey(apiKey: string): string {
  return createHash("sha256").update(apiKey.trim()).digest("hex").slice(0, 16);
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length >= 14) {
    return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
  }
  if (trimmed.length > 6) {
    return `${trimmed.slice(0, 2)}...${trimmed.slice(-3)}`;
  }
  return trimmed.length > 0 ? "***" : "";
}

/**
 * Both the provider bridge (`.../commandcode-api/bridge-data`) and the host
 * entry (`.../commandcode-api` or `.../commandcode-api/host-data`) run on the
 * same host daemon. Storing runtime state in the shared plugin root lets both
 * see live cooldowns and active-account switches cleanly.
 */
export function resolveSharedFile(dataDir: string, fileName: string): string {
  const leaf = basename(dataDir);
  const rootDir = leaf === "bridge-data" || leaf === "host-data" ? dirname(dataDir) : dataDir;
  return join(rootDir, fileName);
}

export function resolveSharedStateFile(dataDir: string): string {
  return resolveSharedFile(dataDir, "account-state.json");
}

export function computeCooldownMs(
  category: string,
  retryAfterMs: number | null | undefined,
  consecutiveFailures: number,
): number {
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(retryAfterMs)));
  }

  const failures = Math.max(1, consecutiveFailures);
  switch (category) {
    case "unauthorized":
      return 60 * 60_000;
    case "budget-exceeded":
      return 15 * 60_000 * Math.min(4, failures);
    case "rate-limit":
      return 60_000 * Math.min(8, 2 ** Math.min(3, failures - 1));
    case "policy":
      return 5 * 60_000;
    case "overloaded":
      return 15_000 * Math.min(4, failures);
    case "connection-failed":
    case "stream-disconnected":
      return 5_000;
    default:
      return 15_000;
  }
}

function defaultState(): PersistedAccountRuntimeState {
  return {
    version: 1,
    roundRobinCursor: 0,
    activeFingerprint: null,
    updatedAt: 0,
    entries: {},
    plans: {},
  };
}

export class AccountStateStore {
  private readonly filePath: string | null;
  private state: PersistedAccountRuntimeState = defaultState();
  private lastLoadedMtimeMs = -1;

  constructor(filePath: string | null = null) {
    this.filePath = filePath;
    this.reloadIfChanged();
  }

  reloadIfChanged(): void {
    if (!this.filePath) return;
    try {
      const st = statSync(this.filePath);
      if (st.mtimeMs === this.lastLoadedMtimeMs) return;
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedAccountRuntimeState>;
      if (raw && raw.version === 1 && typeof raw.entries === "object" && raw.entries !== null) {
        this.state = {
          version: 1,
          roundRobinCursor:
            typeof raw.roundRobinCursor === "number" && Number.isFinite(raw.roundRobinCursor)
              ? Math.max(0, Math.floor(raw.roundRobinCursor))
              : 0,
          activeFingerprint: typeof raw.activeFingerprint === "string" ? raw.activeFingerprint : null,
          updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : st.mtimeMs,
          entries: { ...raw.entries },
          plans: raw.plans && typeof raw.plans === "object" ? { ...raw.plans } : {},
        };
      }
      this.lastLoadedMtimeMs = st.mtimeMs;
    } catch {
      // Missing or invalid state file falls back to clean in-memory state.
    }
  }

  private save(): void {
    this.state.updatedAt = Date.now();
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2), { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, this.filePath);
      try {
        this.lastLoadedMtimeMs = statSync(this.filePath).mtimeMs;
      } catch {
        // Ignore stat refresh error.
      }
    } catch (error) {
      // Runtime state persistence must never break a turn, but a silent failure
      // means cooldowns quietly stop being honoured, so it is reported.
      logWarn(`failed to persist account runtime state: ${describeError(error)}`);
    }
  }

  private getOrCreateEntry(fingerprint: string): AccountRuntimeEntry {
    const existing = this.state.entries[fingerprint];
    if (existing) return existing;
    const created: AccountRuntimeEntry = {
      fingerprint,
      consecutiveFailures: 0,
      switchAwayCount: 0,
      successCount: 0,
    };
    this.state.entries[fingerprint] = created;
    return created;
  }

  getActiveFingerprint(): string | null {
    this.reloadIfChanged();
    return this.state.activeFingerprint;
  }

  getUpdatedAt(): number {
    this.reloadIfChanged();
    return this.state.updatedAt;
  }

  getAllEntries(): Readonly<Record<string, AccountRuntimeEntry>> {
    this.reloadIfChanged();
    return this.state.entries;
  }

  getPlanInfo(fingerprint: string): DetectedAccountPlan | undefined {
    this.reloadIfChanged();
    return this.state.plans?.[fingerprint];
  }

  getAllPlans(): Readonly<Record<string, DetectedAccountPlan>> {
    this.reloadIfChanged();
    return this.state.plans ?? {};
  }

  setPlanInfo(plan: DetectedAccountPlan): void {
    this.reloadIfChanged();
    this.state.plans ??= {};
    this.state.plans[plan.fingerprint] = plan;
    this.save();
  }

  /**
   * Select candidate accounts for a request according to the active strategy.
   * When `modelMinimumPlan` is provided, accounts whose detected plan fits the
   * model rank ahead of insufficient-plan accounts.
   *
   * Selection does not write to disk: the round-robin cursor is runtime state
   * whose loss only re-begins the rotation, and a read that silently persisted
   * made every dispatch a disk write (and a cross-instance write race).
   */
  selectCandidates(
    accounts: readonly AccountCandidate[],
    strategy: AccountStrategy = "failover",
    now = Date.now(),
    options?: { modelMinimumPlan?: string | null },
  ): { candidates: AccountCandidate[]; allCoolingDown: boolean } {
    this.reloadIfChanged();
    const enabled = accounts
      .filter((a) => a.enabled && a.apiKey.trim().length > 0)
      .sort((a, b) => a.order - b.order);

    if (enabled.length === 0) {
      return { candidates: [], allCoolingDown: false };
    }

    const fitScore = (account: AccountCandidate): number => {
      if (!options?.modelMinimumPlan) return 2;
      const plan = this.state.plans?.[account.fingerprint];
      return accountModelFitScore({
        accountPlanId: plan?.planId,
        hasExtraCredits: plan?.hasExtraCredits,
        modelMinimumPlan: options.modelMinimumPlan,
      });
    };

    const healthy: AccountCandidate[] = [];
    const cooled: Array<{ account: AccountCandidate; cooldownUntil: number; unauthorized: boolean; fit: number }> = [];

    for (const account of enabled) {
      const entry = this.state.entries[account.fingerprint];
      const cooldownUntil = entry?.cooldownUntil ?? 0;
      if (cooldownUntil > now) {
        cooled.push({
          account,
          cooldownUntil,
          unauthorized: entry?.errorCategory === "unauthorized",
          fit: fitScore(account),
        });
      } else {
        healthy.push(account);
      }
    }

    if (healthy.length > 0) {
      if (strategy === "round-robin" && healthy.length > 1) {
        // Advance the cursor over the stable account order, not over the
        // healthy subset: a cooldown must not shift whose turn is next.
        const cursor = this.state.roundRobinCursor % enabled.length;
        this.state.roundRobinCursor = (this.state.roundRobinCursor + 1) % 1_000_000_000;
        const rotated = [...enabled.slice(cursor), ...enabled.slice(0, cursor)].filter((account) =>
          healthy.some((candidate) => candidate.id === account.id),
        );
        if (options?.modelMinimumPlan) {
          rotated.sort((a, b) => fitScore(b) - fitScore(a));
        }
        return { candidates: rotated, allCoolingDown: false };
      }
      if (options?.modelMinimumPlan) {
        healthy.sort((a, b) => fitScore(b) - fitScore(a) || a.order - b.order);
      }
      return { candidates: healthy, allCoolingDown: false };
    }

    cooled.sort((a, b) => {
      if (a.unauthorized !== b.unauthorized) return a.unauthorized ? 1 : -1;
      if (b.fit !== a.fit) return b.fit - a.fit;
      return a.cooldownUntil - b.cooldownUntil;
    });

    // Everything is cooling down: report that instead of handing back one
    // account that is known to fail, so the caller can wait out the soonest
    // cooldown rather than burn a request.
    return { candidates: [], allCoolingDown: true };
  }

  /**
   * Milliseconds until the soonest cooling account frees up, or null when none
   * are cooling down. Used to ride out a short cooldown instead of failing the
   * turn on a five-second stream hiccup.
   */
  msUntilNextAvailable(accounts: readonly AccountCandidate[], now = Date.now()): number | null {
    this.reloadIfChanged();
    let soonest: number | null = null;
    for (const account of accounts) {
      if (!account.enabled || account.apiKey.trim().length === 0) continue;
      const until = this.state.entries[account.fingerprint]?.cooldownUntil ?? 0;
      if (until > now) {
        const wait = until - now;
        if (soonest === null || wait < soonest) soonest = wait;
      }
    }
    return soonest;
  }

  markSuccess(fingerprint: string, now = Date.now()): void {
    this.reloadIfChanged();
    const entry = this.getOrCreateEntry(fingerprint);
    entry.lastUsedAt = now;
    entry.lastSuccessAt = now;
    entry.consecutiveFailures = 0;
    entry.successCount += 1;
    delete entry.cooldownUntil;
    delete entry.cooldownReason;
    delete entry.errorCategory;
    this.state.activeFingerprint = fingerprint;
    this.save();
  }

  markFailure(
    fingerprint: string,
    failure: { category: string; message: string; retryAfterMs?: number | null },
    now = Date.now(),
  ): number {
    this.reloadIfChanged();
    const entry = this.getOrCreateEntry(fingerprint);
    entry.lastUsedAt = now;
    entry.consecutiveFailures += 1;
    entry.switchAwayCount += 1;
    entry.errorCategory = failure.category;
    entry.cooldownReason = failure.message.slice(0, 300);
    const cooldownMs = computeCooldownMs(
      failure.category,
      failure.retryAfterMs,
      entry.consecutiveFailures,
    );
    entry.cooldownUntil = now + cooldownMs;
    if (this.state.activeFingerprint === fingerprint) {
      this.state.activeFingerprint = null;
    }
    this.save();
    return entry.cooldownUntil;
  }

  resetCooldowns(fingerprint?: string): void {
    this.reloadIfChanged();
    if (fingerprint) {
      const entry = this.state.entries[fingerprint];
      if (entry) {
        delete entry.cooldownUntil;
        delete entry.cooldownReason;
        delete entry.errorCategory;
        entry.consecutiveFailures = 0;
      }
    } else {
      for (const entry of Object.values(this.state.entries)) {
        delete entry.cooldownUntil;
        delete entry.cooldownReason;
        delete entry.errorCategory;
        entry.consecutiveFailures = 0;
      }
    }
    this.save();
  }

  getSummary(
    candidate: Pick<AccountCandidate, "fingerprint" | "enabled">,
    now = Date.now(),
  ): AccountRuntimeSummary {
    this.reloadIfChanged();
    const entry = this.state.entries[candidate.fingerprint];
    const isCoolingDown = Boolean(entry?.cooldownUntil && entry.cooldownUntil > now);

    let status: AccountStatusKind = "ready";
    if (!candidate.enabled) {
      status = "disabled";
    } else if (isCoolingDown) {
      if (entry?.errorCategory === "unauthorized") {
        status = "unauthorized";
      } else if (entry?.errorCategory === "budget-exceeded") {
        status = "exhausted";
      } else {
        status = "cooldown";
      }
    }

    return {
      status,
      cooldownUntil: isCoolingDown ? (entry?.cooldownUntil ?? null) : null,
      cooldownReason: entry?.cooldownReason ?? null,
      lastError: entry?.cooldownReason ?? null,
      lastUsedAt: entry?.lastUsedAt ?? null,
      lastSuccessAt: entry?.lastSuccessAt ?? null,
      successCount: entry?.successCount ?? 0,
      switchAwayCount: entry?.switchAwayCount ?? 0,
      isCurrentActive: this.state.activeFingerprint === candidate.fingerprint,
    };
  }
}

/**
 * Refresh cached subscription plans for any enabled accounts missing a fresh entry.
 */
export async function ensureAccountPlans(args: {
  accounts: readonly AccountCandidate[];
  accountStore: AccountStateStore;
  baseURL?: string;
  http1?: boolean;
  forceRefresh?: boolean;
  maxAgeMs?: number;
}): Promise<DetectedAccountPlan[]> {
  const now = Date.now();
  const enabled = args.accounts.filter((a) => a.enabled && a.apiKey.trim().length > 0);
  const results: DetectedAccountPlan[] = [];
  const stale: AccountCandidate[] = [];

  for (const acc of enabled) {
    const cached = args.accountStore.getPlanInfo(acc.fingerprint);
    if (!args.forceRefresh && isPlanCacheFresh(cached, now, args.maxAgeMs)) {
      results.push(cached);
    } else {
      stale.push(acc);
    }
  }

  if (stale.length > 0) {
    const settled = await Promise.allSettled(
      stale.map((acc) =>
        detectAccountPlan({
          fingerprint: acc.fingerprint,
          apiKey: acc.apiKey,
          baseURL: args.baseURL,
          http1: args.http1,
        }),
      ),
    );
    for (let i = 0; i < settled.length; i += 1) {
      const outcome = settled[i]!;
      const acc = stale[i]!;
      if (outcome.status === "fulfilled" && outcome.value.plan) {
        args.accountStore.setPlanInfo(outcome.value.plan);
        results.push(outcome.value.plan);
      } else {
        const cached = args.accountStore.getPlanInfo(acc.fingerprint);
        if (cached) results.push(cached);
      }
    }
  }

  return results;
}

/** Waits at most this long for a cooling account to free up before giving up. */
export const ACCOUNT_WAIT_BUDGET_MS = 20_000;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Selects accounts, riding out a short cooldown instead of failing the turn.
 *
 * A disconnection costs five seconds of cooldown; surfacing that as
 * "all accounts cooling down" made a momentary blip look like the account pool
 * being exhausted. Only waits when the soonest release fits in the budget, so a
 * long rate-limit window still fails fast.
 */
export async function selectCandidatesWithWait(args: {
  accountStore: AccountStateStore;
  accounts: readonly AccountCandidate[];
  strategy: AccountStrategy;
  modelMinimumPlan?: string | null;
  signal?: AbortSignal;
  waitBudgetMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<{ candidates: AccountCandidate[]; allCoolingDown: boolean; waitedMs: number }> {
  const budget = args.waitBudgetMs ?? ACCOUNT_WAIT_BUDGET_MS;
  const now = args.now ?? (() => Date.now());
  const sleep = args.sleep ?? defaultSleep;
  const select = () =>
    args.accountStore.selectCandidates(args.accounts, args.strategy, now(), {
      modelMinimumPlan: args.modelMinimumPlan,
    });

  let selection = select();
  let waitedMs = 0;
  while (
    selection.candidates.length === 0 &&
    selection.allCoolingDown &&
    waitedMs < budget &&
    !args.signal?.aborted
  ) {
    const remaining = args.accountStore.msUntilNextAvailable(args.accounts, now());
    if (remaining === null || remaining > budget - waitedMs) break;
    const pause = Math.max(50, remaining + 25);
    await sleep(pause, args.signal);
    waitedMs += pause;
    if (args.signal?.aborted) break;
    selection = select();
  }
  return { ...selection, waitedMs };
}
