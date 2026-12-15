/**
 * `bb commandcode-api` — the two questions about the account pool that used to
 * need the settings screen: what is in it, and how do I clear a cooldown.
 *
 * This file only formats: `accounts_list` builds the payload and
 * `accounts_reset_cooldowns` clears, so the CLI cannot disagree with the
 * settings screen about either. Nothing here runs until someone invokes the
 * command, and every network-touching helper it calls keeps its own `VITEST`
 * guard.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { PluginCliError, cliCommand, defineCli } from "@get-bb/plugin-sdk";
import { describeFailureCategory, formatRemaining } from "./account-presentation.js";
import { PROVIDER_ID } from "./constants.js";
import type { AccountView, AccountsStatePayload, HostView } from "./shared-contract.js";

/** One enrolled machine, as this plugin's server lists it. */
export interface CliHost {
  id: string;
  name: string;
  connected: boolean;
}

/** What one machine reported after being told to forget its cooldowns. */
export interface CliCooldownReset {
  id: string;
  name: string;
  reachable: boolean;
}

/**
 * The server-side capabilities the CLI reads and changes. The plugin factory
 * passes its own closures, so the CLI never imports the server back (which
 * would be a cycle).
 */
export interface CommandCodeCliServer {
  /** The same payload `accounts_list` answers with. */
  buildAccountsPayload(options?: { hostId?: string }): Promise<AccountsStatePayload>;
  listHosts(): Promise<CliHost[]>;
  /** Clear cooldowns on the server and on every machine that should hear it. */
  resetCooldowns(input: {
    fingerprints?: readonly string[];
    hostId?: string;
  }): Promise<CliCooldownReset[]>;
}

export interface RegisterCommandCodeCliArgs extends CommandCodeCliServer {
  bb: BbPluginApi;
}

/** The account has no detected plan yet; the row still needs a cell. */
const NO_PLAN = "—";

/**
 * Files that may carry this plugin's version, nearest first. `bb plugin build`
 * writes `server.meta.json` beside the bundle; a checkout only has the root
 * `package.json`.
 */
const VERSION_SOURCES: ReadonlyArray<{ readonly path: readonly string[]; readonly key: string }> = [
  { path: ["server.meta.json"], key: "pluginVersion" },
  { path: ["..", "package.json"], key: "version" },
  { path: ["package.json"], key: "version" },
];

let cachedVersion: string | null = null;

/**
 * The version this plugin was built as. Read from its own artifact instead of
 * a constant here, which would drift from `package.json` on the next release.
 */
export function pluginVersion(): string {
  if (cachedVersion !== null) return cachedVersion;
  const here = dirname(fileURLToPath(import.meta.url));
  for (const source of VERSION_SOURCES) {
    try {
      const parsed = JSON.parse(readFileSync(join(here, ...source.path), "utf8")) as Record<
        string,
        unknown
      >;
      const value = parsed[source.key];
      if (typeof value === "string" && value.trim().length > 0) {
        cachedVersion = value.trim();
        return cachedVersion;
      }
    } catch {
      // Try the next candidate.
    }
  }
  cachedVersion = "unknown";
  return cachedVersion;
}

/**
 * `--host` accepts an id or a name, because `bb` prints names while every RPC
 * takes ids. An unknown value names the machines that would have worked.
 */
export function resolveHost(hosts: ReadonlyArray<CliHost>, wanted: string): CliHost {
  const needle = wanted.trim();
  const lowered = needle.toLowerCase();
  const match =
    hosts.find((host) => host.id === needle) ??
    hosts.find((host) => host.name === needle) ??
    hosts.find((host) => host.name.toLowerCase() === lowered) ??
    hosts.find((host) => host.id.toLowerCase() === lowered);
  if (match !== undefined) return match;

  const known = hosts.map((host) => `${host.name} (${host.id})`);
  throw new PluginCliError(`Unknown machine "${wanted}".`, {
    code: "unknown_host",
    hint:
      known.length === 0
        ? "This server lists no machines yet."
        : `Known machines: ${known.join(", ")}.`,
    exitCode: 1,
  });
}

/**
 * `--account` accepts a fingerprint or a label. `null` means "the whole pool";
 * a value that matches nothing names the accounts it could have matched.
 */
export function selectAccounts(
  accounts: ReadonlyArray<AccountView>,
  wanted: string | undefined,
): AccountView[] | null {
  if (wanted === undefined) return null;
  const needle = wanted.trim();

  const byFingerprint = accounts.filter((account) => account.fingerprint === needle);
  if (byFingerprint.length > 0) return byFingerprint;

  const lowered = needle.toLowerCase();
  const byLabel = accounts.filter((account) => account.label.toLowerCase() === lowered);
  if (byLabel.length > 0) return byLabel;

  const known = accounts.map((account) => `${account.label} (${account.keyPreview})`);
  throw new PluginCliError(`No account matches "${wanted}".`, {
    code: "unknown_account",
    hint:
      known.length === 0
        ? "The pool is empty: add a key in the plugin settings or run `cmd login`."
        : `Known accounts: ${known.join(", ")}.`,
    exitCode: 1,
  });
}

function widest(values: ReadonlyArray<string>): number {
  return values.reduce((longest, value) => Math.max(longest, value.length), 0);
}

/**
 * One account's state in the words the settings row uses: `ready`,
 * `cooling down 3m 20s (rate limit)`, `exhausted`, `invalid key`, `disabled`.
 */
function describeAccountState(account: AccountView, now: number): string {
  if (!account.enabled || account.status === "disabled") return "disabled";
  if (account.status === "unauthorized") return "invalid key";
  if (account.status === "cooldown" || account.status === "exhausted") {
    const parts = [account.status === "exhausted" ? "exhausted" : "cooling down"];
    if (account.cooldownUntil !== null) parts.push(formatRemaining(account.cooldownUntil, now));
    const reason = describeFailureCategory(account.cooldownReason);
    if (reason !== null) parts.push(`(${reason})`);
    return parts.join(" ");
  }
  return "ready";
}

/**
 * A `cmd login` key lives in one machine's home directory, so it can only serve
 * turns there: the shared list says so instead of claiming it is shared.
 */
function describeAccountRowState(account: AccountView, now: number): string {
  const state = describeAccountState(account, now);
  if (account.source !== "auth-file") return state;
  return state === "ready" ? "this machine only" : `${state} · this machine only`;
}

function renderAccountRows(accounts: ReadonlyArray<AccountView>, now: number): string[] {
  if (accounts.length === 0) {
    return ["  (no accounts: add a key in the plugin settings or run `cmd login`)"];
  }
  const numberWidth = String(accounts.length).length;
  const labelWidth = widest(accounts.map((account) => account.label));
  const keyWidth = widest(accounts.map((account) => account.keyPreview));
  const planWidth = widest(accounts.map((account) => account.planLabel ?? NO_PLAN));
  return accounts.map((account, index) => {
    const cells = [
      String(index + 1).padStart(numberWidth),
      account.label.padEnd(labelWidth),
      account.keyPreview.padEnd(keyWidth),
      (account.planLabel ?? NO_PLAN).padEnd(planWidth),
      describeAccountRowState(account, now),
    ];
    return ` ${cells.join("  ")}`.trimEnd();
  });
}

/** What one machine can serve a turn with, or just `offline`. */
function describeHostState(host: HostView): string {
  if (!host.reachable) return "offline";
  const sources: string[] = [];
  if (host.readyCount > 0) sources.push("shared");
  if (host.localAuthPresent) sources.push("cmd login");
  return sources.length === 0 ? "no key" : `ready (${sources.join(" + ")})`;
}

function renderHostRows(hosts: ReadonlyArray<HostView>): string[] {
  const nameWidth = widest(hosts.map((host) => host.name));
  return hosts.map((host) => ` ${host.name.padEnd(nameWidth)}  ${describeHostState(host)}`.trimEnd());
}

/**
 * The machine whose state the account list reports on: its active account, its
 * `cmd login` file, and how much of the pool is ready there. The header names
 * the machine whenever naming it helps: two or more machines to tell apart, or
 * a `--host` that asked about one in particular.
 */
function renderStateHost(payload: AccountsStatePayload, target: CliHost | null): string[] {
  const stateHost = payload.stateHost;
  const host =
    stateHost === null ? null : (payload.hosts.find((entry) => entry.id === stateHost.id) ?? null);
  const name = stateHost?.name ?? target?.name ?? null;
  const named = name !== null && (target !== null || payload.hosts.length > 1);
  const header = named ? `This machine (${name})` : "This machine";
  if (host === null || !host.reachable) return [header, " offline"];

  const login = host.localAuthPresent
    ? `present${host.localAuthLabel === null ? "" : ` (${host.localAuthLabel})`}`
    : "absent";
  return [
    header,
    ` active: ${host.activeLabel ?? NO_PLAN}   cmd login: ${login}   ready ${host.readyCount} / cooling ${host.cooldownCount}`,
  ];
}

/** The human-readable `status` report. */
function renderStatus(
  payload: AccountsStatePayload,
  version: string,
  target: CliHost | null,
): string {
  const lines = [
    `${PROVIDER_ID}  ${version}   strategy=${payload.strategy}   hosts=${payload.hosts.length}`,
    "",
    "Accounts (shared by every host)",
    ...renderAccountRows(payload.accounts, Date.now()),
  ];
  // One machine has nothing to compare against; the block below already says
  // everything the list would.
  if (payload.hosts.length > 1) {
    lines.push("", "Machines", ...renderHostRows(payload.hosts));
  }
  lines.push("", ...renderStateHost(payload, target));
  return `${lines.join("\n")}\n`;
}

function pluralAccounts(count: number): string {
  return count === 1 ? "account" : "accounts";
}

/** Register the `bb commandcode-api` subcommand. Inert until it is invoked. */
export function registerCommandCodeCli(args: RegisterCommandCodeCliArgs): void {
  const { bb, ...server } = args;
  // Older bb builds, and harnesses that stand in for one, have no CLI surface.
  if (typeof bb.cli?.register !== "function") return;

  bb.cli.register(
    defineCli({
      name: PROVIDER_ID,
      summary: "Inspect and repair the Command Code API account pool",
      description:
        "The account list is shared by every machine; cooldowns and the `cmd login` file belong to one machine each.",
      commands: {
        status: cliCommand({
          summary: "Show the account pool, its cooldowns, and the machine serving turns",
          options: {
            host: {
              type: "string",
              placeholder: "id-or-name",
              description: "Report one machine instead of every connected one.",
            },
            json: {
              type: "boolean",
              description: "Print machine-readable JSON output.",
            },
          },
          async run({ options }) {
            const target =
              options.host === undefined
                ? null
                : resolveHost(await server.listHosts(), options.host);
            const payload = await server.buildAccountsPayload(
              target === null ? undefined : { hostId: target.id },
            );
            const version = pluginVersion();
            if (options.json) {
              return {
                exitCode: 0,
                stdout: `${JSON.stringify({ ok: true, version, ...payload }, null, 2)}\n`,
              };
            }
            return {
              exitCode: 0,
              stdout: renderStatus(payload, version, target),
            };
          },
        }),
        reset: cliCommand({
          summary: "Clear account cooldowns without opening settings",
          options: {
            account: {
              type: "string",
              placeholder: "fingerprint-or-label",
              description: "One account by fingerprint or label; every account by default.",
            },
            host: {
              type: "string",
              placeholder: "id-or-name",
              description: "Only this machine; every connected machine by default.",
            },
            json: {
              type: "boolean",
              description: "Print machine-readable JSON output.",
            },
          },
          async run({ options }) {
            const target =
              options.host === undefined
                ? null
                : resolveHost(await server.listHosts(), options.host);
            // Read first: the payload is where "how many were cooling down"
            // lives, and a reset leaves nothing to count afterwards.
            const before = await server.buildAccountsPayload(
              target === null ? undefined : { hostId: target.id },
            );
            const selected = selectAccounts(before.accounts, options.account);
            const cleared = (selected ?? before.accounts).filter(
              (account) => account.cooldownUntil !== null,
            ).length;
            const results = await server.resetCooldowns({
              ...(selected === null
                ? {}
                : { fingerprints: selected.map((account) => account.fingerprint) }),
              ...(target === null ? {} : { hostId: target.id }),
            });
            // A machine that did not answer kept its own state, so the report
            // names only the machine the payload actually read.
            const stateHost = before.stateHost;

            if (options.json) {
              return {
                exitCode: 0,
                stdout: `${JSON.stringify({ ok: true, cleared, host: stateHost, hosts: results }, null, 2)}\n`,
              };
            }
            const counted = `${cleared} ${pluralAccounts(cleared)}`;
            const line =
              stateHost !== null
                ? `Cleared cooldowns for ${counted} on ${stateHost.name}.`
                : target !== null
                  ? `${target.name} is offline; cleared cooldowns for ${counted} in the server's bookkeeping.`
                  : `Cleared cooldowns for ${counted} in the server's bookkeeping; no machine answered.`;
            return { exitCode: 0, stdout: `${line}\n` };
          },
        }),
      },
    }),
  );
}
