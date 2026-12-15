/**
 * Wording shared by the Settings list (`app.tsx`) and the provider status line
 * (`host.ts`). Which account is tried next, where a key came from, and how long
 * a cooldown still runs are questions about the same pool, so both surfaces
 * answer them with one set of phrases instead of two.
 *
 * No React and no Node imports here: the settings UI and the host bridge both
 * import this module, and it must stay safe on either side. The two contract
 * types are imported as types only, so nothing from `zod` follows them in.
 */

import type { AccountView, HostView } from "./shared-contract.js";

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
    return "Missing Command Code API key (add keys in plugin settings, set COMMANDCODE_API_KEY in an environment, or import this machine's `cmd login`).";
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
  /** `✓ keys`, `✕ no keys · cmd login` or `✕ no keys`, or `offline`. */
  detail: string;
  status: MachineStatus;
  /** The machine whose state the account list reports on. */
  primary: boolean;
}

/**
 * One segment per machine, saying what it can serve with: `keys` when the
 * shared account list holds a key that is not cooling down there, because keys
 * are the thing the reader adds and imports. The machine's own
 * `~/.commandcode/auth.json` is not a way to serve a turn — the key has to be
 * imported into the list first — so it is reported after the verdict rather
 * than counted as one.
 */
export function describeMachineSegments(hosts: ReadonlyArray<HostViewLike>): MachineSegment[] {
  return hosts.map((host) => {
    if (!host.reachable) {
      return { name: host.name, detail: "offline", status: "offline", primary: host.isPrimary };
    }
    if (host.readyCount > 0) {
      return { name: host.name, detail: "✓ keys", status: "ready", primary: host.isPrimary };
    }
    return {
      name: host.name,
      detail: host.localAuthPresent ? "✕ no keys · cmd login" : "✕ no keys",
      status: "no-key",
      primary: host.isPrimary,
    };
  });
}

/**
 * The mark `describeMachineSegments` puts in front of a machine's detail. The
 * CLI's `Machines` line runs those segments in a row where the tick earns its
 * place; a picker option has no room for it.
 */
const MACHINE_DETAIL_MARK = /^[✓✕]\s*/;

/** One option of the Settings `Machine` picker: `<name> · <what it can serve>`. */
export function describeMachineOption(host: HostView): string {
  const [segment] = describeMachineSegments([host]);
  const detail = segment === undefined ? "offline" : segment.detail.replace(MACHINE_DETAIL_MARK, "");
  return `${host.name} · ${detail}`;
}

/**
 * The rows the settings list draws from the shared list. `auth-file` is not one
 * of them: that key belongs to a machine rather than to the list, so the
 * screen's `Machine state` section reports it — and offers to import it —
 * instead of drawing the same key twice.
 */
export function poolAccountRows(accounts: ReadonlyArray<AccountView>): AccountView[] {
  return accounts.filter((account) => account.source !== "auth-file");
}

/**
 * What one row of that list says about the key itself, as opposed to what one
 * machine reports about using it. How long a cooldown still runs is that
 * machine's own business and is drawn by `Machine state`; a key the gateway
 * rejected is rejected everywhere, and a disabled key is disabled everywhere, so
 * those two are the whole of the list's own state.
 */
export interface AccountRowFacts {
  /** The one chip the row carries: `invalid key`, or nothing at all. */
  badge: string | null;
  /** A disabled key stays listed, grayed out, with `Enable` to bring it back. */
  muted: boolean;
}

export function describeAccountRow(account: {
  enabled: boolean;
  status: string;
}): AccountRowFacts {
  return {
    badge: account.status === "unauthorized" ? "invalid key" : null,
    muted: !account.enabled || account.status === "disabled",
  };
}

/**
 * `present` means this machine has a `~/.commandcode/auth.json` to import;
 * `missing` means it has none. Whether the imported key is cooling down is the
 * machine's own row, reported by `describeMachineState`, not a property of the
 * login itself.
 */
export type LocalLoginState = "present" | "missing";

/** The `cmd login` row of the Settings `Machine state` section. */
export interface LocalLoginRow {
  state: LocalLoginState;
  label: string | null;
  keyPreview: string | null;
}

/**
 * `cmd login` as the machine reports it: the key to import, named the way
 * `cmd login` wrote it, or nothing at all. No machine answered means nothing to
 * import, so it reads the same as a machine without the file.
 */
export function describeLocalLoginRow(host: HostView | null): LocalLoginRow {
  if (host === null || !host.localAuthPresent) {
    return { state: "missing", label: null, keyPreview: null };
  }
  return {
    state: "present",
    label: host.localAuthLabel,
    keyPreview: host.localAuthKeyPreview,
  };
}

/**
 * One key that is out on that machine. The countdown belongs to the machine, so
 * the control that clears it does too: `Reset` answers for this fingerprint.
 */
export interface CoolingRow {
  /** The account's label, the way the list names it. */
  label: string;
  /** `3m 20s`, or `3m 20s (rate limit)` when the reason is known. */
  detail: string;
  /** The key the cooldown belongs to; `Reset` clears that one. */
  fingerprint: string;
}

/**
 * What one machine reports beyond the shared list: the account that would serve
 * there, and the keys it is refusing right now. The account list is shared, but
 * these three answers are that machine's own, so they are read from its view
 * and the rows it reported instead of from the list itself.
 */
export interface MachineStateRows {
  /** The account a turn would use there; null when nothing is selected yet. */
  serving: string | null;
  /** One per key cooling down on that machine. */
  cooling: CoolingRow[];
  /** Labels of keys the gateway rejected there. */
  invalid: string[];
}

/**
 * The `Machine state` section's three rows, ready to print. A machine that never
 * answered has no state to report, so the caller gets empty rows and an empty
 * `serving` instead of a list of keys that belong to some other machine.
 */
export function describeMachineState(
  accounts: ReadonlyArray<AccountView>,
  host: HostView | null,
  now: number,
): MachineStateRows {
  if (host === null) return { serving: null, cooling: [], invalid: [] };

  const cooling: CoolingRow[] = [];
  const invalid: string[] = [];
  for (const account of accounts) {
    if (account.status === "unauthorized") {
      invalid.push(account.label);
      continue;
    }
    if (account.status !== "cooldown" && account.status !== "exhausted") continue;
    // A cooldown that already ran out is a ready key; it keeps its status until
    // the next turn rewrites it, so the clock decides whether it is listed.
    if (account.cooldownUntil === null || account.cooldownUntil <= now) continue;
    const remaining = formatRemaining(account.cooldownUntil, now);
    const reason = describeFailureCategory(account.cooldownReason);
    cooling.push({
      label: account.label,
      detail: reason === null ? remaining : `${remaining} (${reason})`,
      fingerprint: account.fingerprint,
    });
  }

  return { serving: host.activeLabel, cooling, invalid };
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
