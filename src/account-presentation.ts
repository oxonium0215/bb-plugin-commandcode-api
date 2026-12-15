/**
 * Wording shared by the Settings list (`app.tsx`) and the provider status line
 * (`host.ts`). Which account is tried next, where a key came from, and how long
 * a cooldown still runs are questions about the same pool, so both surfaces
 * answer them with one set of phrases instead of two.
 *
 * No React and no Node imports here: the settings UI and the host bridge both
 * import this module, and it must stay safe on either side.
 */

export type AccountSource = "gui" | "settings" | "env" | "auth-file";

/** Seconds left on a cooldown, in the same shape the account row always used. */
export function formatRemaining(targetMs: number | null, nowMs: number): string {
  if (!targetMs || targetMs <= nowMs) return "0s";
  const totalSec = Math.ceil((targetMs - nowMs) / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

/**
 * Badge wording for where a key was found. `gui` and `settings` are the same
 * place — the account list in this plugin's settings — and the second spelling
 * is kept for older stored state.
 */
export function describeAccountSource(source: AccountSource): string {
  switch (source) {
    case "env":
      return "This environment";
    case "auth-file":
      return "cmd login";
    default:
      return "Settings";
  }
}

/** Lowercase form used inside the provider status line's parentheses. */
function sourcePhrase(source: AccountSource): string {
  switch (source) {
    case "env":
      return "this environment";
    case "auth-file":
      return "cmd login";
    default:
      return "settings";
  }
}

/**
 * How the gateway failure categories read in a sentence. Anything unknown is
 * shown as-is: a stored cooldown reason is often the raw error text, and
 * inventing a label for it would hide what actually happened.
 */
const FAILURE_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  "rate-limit": "rate limit",
  "budget-exceeded": "budget",
  unauthorized: "invalid key",
  policy: "policy",
  overloaded: "overloaded",
  "connection-failed": "connection",
  "stream-disconnected": "stream dropped",
};

export function describeFailureCategory(category: string | null | undefined): string | null {
  if (category === null || category === undefined) return null;
  const trimmed = category.trim();
  if (trimmed.length === 0) return null;
  return FAILURE_CATEGORY_LABELS[trimmed] ?? trimmed;
}

/**
 * One badge for "this account will not serve a request right now", naming both
 * the reason and how long it lasts: `Cooling down · rate limit · 3m 20s`.
 * A ready account has no issue, so it has no badge.
 */
export function describeAccountIssue(
  account: {
    enabled: boolean;
    status: string;
    cooldownReason: string | null;
    cooldownUntil: number | null;
  },
  nowMs: number,
): string | null {
  if (!account.enabled || account.status === "disabled") return "Disabled";
  if (account.status === "unauthorized") return "Invalid key";

  const headline =
    account.status === "exhausted"
      ? "Exhausted"
      : account.status === "cooldown"
        ? "Cooling down"
        : null;
  if (headline === null) return null;

  const parts = [headline];
  const reason = describeFailureCategory(account.cooldownReason);
  if (reason !== null) parts.push(reason);
  if (account.cooldownUntil !== null) parts.push(formatRemaining(account.cooldownUntil, nowMs));
  return parts.join(" · ");
}

/**
 * The provider's status line: which account a turn would use, where that key
 * came from, and how much of the pool is ready. This is the only place the
 * wording lives, so the bridge cannot drift from the settings list again.
 */
export function describePoolStatus(args: {
  accounts: ReadonlyArray<{
    label: string;
    source: AccountSource;
    status: string;
    cooldownUntil: number | null;
    cooldownReason: string | null;
  }>;
  activeLabel: string | null;
  activePlanLabel: string | null;
  activeSource: AccountSource | null;
  nowMs: number;
  /** Plan labels across the whole pool, in account order. */
  planLabels?: ReadonlyArray<string | null>;
}): string {
  const { accounts, activeLabel, activePlanLabel, activeSource, nowMs, planLabels } = args;

  if (accounts.length === 0) {
    return "Missing Command Code API key (add keys in plugin settings, set COMMANDCODE_API_KEY in an environment, or run `cmd login`).";
  }

  // The pool is matched by label because that is what the caller reports; two
  // accounts sharing a label can only make this pick the first of them.
  const active =
    activeLabel === null ? null : (accounts.find((account) => account.label === activeLabel) ?? null);

  if (active !== null && active.status === "unauthorized") {
    return `Key rejected (${active.label} · ${sourcePhrase(active.source)})`;
  }

  const readyCount = accounts.filter((account) => account.status === "ready").length;
  if (readyCount === 0) {
    const soonest = soonestCooldown(accounts, nowMs);
    return soonest === null
      ? "All accounts cooling down"
      : `All accounts cooling down (soonest ${formatRemaining(soonest, nowMs)})`;
  }

  if (accounts.length === 1) {
    const only = accounts[0]!;
    const parts: string[] = [];
    if (activePlanLabel !== null) parts.push(activePlanLabel);
    parts.push(only.label, sourcePhrase(only.source));
    return `Ready (${parts.join(" · ")})`;
  }

  const parts = [`${readyCount}/${accounts.length} ready`];
  const plans = collectPlanLabels(planLabels, activePlanLabel);
  if (plans.length > 0) parts.push(plans.join("/"));
  if (activeLabel !== null) {
    const source = activeSource ?? active?.source ?? null;
    parts.push(
      source === null
        ? `active: ${activeLabel}`
        : `active: ${activeLabel} · ${sourcePhrase(source)}`,
    );
  }
  return `Ready (${parts.join(" · ")})`;
}

/**
 * A machine as the settings screen lists it. Only the fields the wording needs,
 * so a payload `HostView` can be passed straight in.
 */
export interface HostViewLike {
  name: string;
  reachable: boolean;
  isPrimary: boolean;
  readyCount: number;
  localAuthPresent: boolean;
}

export type MachineStatus = "ready" | "no-key" | "offline";

export interface MachineSegment {
  name: string;
  /** `✓ shared + cmd login`, `✕ no key` or `offline`. */
  detail: string;
  status: MachineStatus;
  /** The machine whose state the account list reports on. */
  primary: boolean;
}

/** The one follow-up a machine with no key at all needs. */
export const NO_KEY_HINT = "run cmd login there, or add it to the shared list";

/**
 * One segment per machine, saying what it can serve with: `shared` when the
 * shared account list holds a key that is not cooling down there, `cmd login`
 * when that machine's own `~/.commandcode/auth.json` exists.
 */
export function describeMachineSegments(hosts: ReadonlyArray<HostViewLike>): MachineSegment[] {
  return hosts.map((host) => {
    if (!host.reachable) {
      return { name: host.name, detail: "offline", status: "offline", primary: host.isPrimary };
    }
    const sources: string[] = [];
    if (host.readyCount > 0) sources.push("shared");
    if (host.localAuthPresent) sources.push("cmd login");
    if (sources.length === 0) {
      return { name: host.name, detail: "✕ no key", status: "no-key", primary: host.isPrimary };
    }
    return {
      name: host.name,
      detail: `✓ ${sources.join(" + ")}`,
      status: "ready",
      primary: host.isPrimary,
    };
  });
}

/**
 * The whole Machines line, e.g.
 * `DESKTOP ✓ shared + cmd login · LAPTOP ✓ cmd login · WSL ✕ no key`.
 * Null when there is nothing to compare: one machine is not a list.
 */
export function describeMachinesRow(hosts: ReadonlyArray<HostViewLike>): string | null {
  if (hosts.length <= 1) return null;
  const segments = describeMachineSegments(hosts);
  const line = segments.map((segment) => `${segment.name} ${segment.detail}`).join(" · ");
  return segments.some((segment) => segment.status === "no-key") ? `${line} — ${NO_KEY_HINT}` : line;
}

/**
 * The `Active` badge names the machine only when there is more than one: with
 * a single machine, "active" already says where.
 */
export function describeActiveBadge(hostName: string | null, hostCount: number): string {
  if (hostName === null || hostCount <= 1) return "Active";
  return `Active on ${hostName}`;
}

function soonestCooldown(
  accounts: ReadonlyArray<{ cooldownUntil: number | null }>,
  nowMs: number,
): number | null {
  let soonest: number | null = null;
  for (const account of accounts) {
    const until = account.cooldownUntil;
    if (until === null || until <= nowMs) continue;
    if (soonest === null || until < soonest) soonest = until;
  }
  return soonest;
}

/** `GOAT/Max`, without repeats; the active plan stands in when none are known. */
function collectPlanLabels(
  planLabels: ReadonlyArray<string | null> | undefined,
  activePlanLabel: string | null,
): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  const push = (label: string | null) => {
    if (label === null) return;
    const trimmed = label.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) return;
    seen.add(trimmed);
    labels.push(trimmed);
  };
  for (const label of planLabels ?? []) push(label);
  if (labels.length === 0) push(activePlanLabel);
  return labels;
}
