import { PluginCliError } from "@get-bb/plugin-sdk";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makeHostResponse,
  type ExperimentalFakeHostRpcCall,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.js";
import { fingerprintKey } from "../src/account-state.js";
import { registerCommandCodeCli, resolveHost, selectAccounts } from "../src/cli.js";
import { accountsStatePayloadSchema, type AccountsStatePayload } from "../src/shared-contract.js";

const MAIN_KEY = "user_main_key_1111";
const MAIN_FP = fingerprintKey(MAIN_KEY);
const BACKUP_KEY = "user_backup_key_2222";
const BACKUP_FP = fingerprintKey(BACKUP_KEY);
const LOCAL_KEY = "user_local_key_9999";
const LOCAL_FP = fingerprintKey(LOCAL_KEY);

const PACKAGE_VERSION = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

type RuntimeEntry = {
  fingerprint: string;
  lastUsedAt?: number;
  lastSuccessAt?: number;
  cooldownUntil?: number;
  cooldownReason?: string;
  errorCategory?: string;
  consecutiveFailures: number;
  switchAwayCount: number;
  successCount: number;
};

type LocalAuth = {
  present: boolean;
  label: string | null;
  keyPreview: string | null;
  fingerprint: string | null;
};

/**
 * One machine as the fake daemon holds it. `answers: false` stands for a
 * machine bb lists as connected whose worker never answers.
 */
interface Machine {
  id: string;
  name: string;
  answers: boolean;
  activeFingerprint: string | null;
  localAuth: LocalAuth;
  entries: Record<string, RuntimeEntry>;
}

const NO_LOGIN: LocalAuth = {
  present: false,
  label: null,
  keyPreview: null,
  fingerprint: null,
};

function cooling(overrides: Partial<RuntimeEntry> = {}): RuntimeEntry {
  return {
    fingerprint: MAIN_FP,
    cooldownUntil: Date.now() + 200_000,
    cooldownReason: "rate-limit",
    errorCategory: "rate-limit",
    consecutiveFailures: 1,
    switchAwayCount: 1,
    successCount: 0,
    ...overrides,
  };
}

function desktop(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "h-desktop",
    name: "DESKTOP-36NR4UT",
    answers: true,
    activeFingerprint: MAIN_FP,
    localAuth: NO_LOGIN,
    entries: { [MAIN_FP]: { fingerprint: MAIN_FP, consecutiveFailures: 0, switchAwayCount: 0, successCount: 3 } },
    ...overrides,
  };
}

function laptop(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "h-laptop",
    name: "LAPTOP-CUF47NVS",
    answers: true,
    activeFingerprint: null,
    localAuth: NO_LOGIN,
    entries: {},
    ...overrides,
  };
}

interface Rig {
  host: FakePluginHost;
  /** Every host RPC the plugin made, in order. */
  calls: ExperimentalFakeHostRpcCall[];
}

const rigs: FakePluginHost[] = [];

afterEach(async () => {
  while (rigs.length > 0) {
    await rigs.pop()!.harness.lifecycle.dispose();
  }
});

async function createRig(machines: Machine[]): Promise<Rig> {
  const calls: ExperimentalFakeHostRpcCall[] = [];
  const host = createFakePluginHost({
    pluginId: "commandcode-api",
    sdk: {
      hosts: {
        list: async () =>
          machines.map((machine) =>
            makeHostResponse({
              id: machine.id,
              name: machine.name,
              status: "connected",
              lifecycle: {
                phase: "active",
                suspendedAt: null,
                message: null,
                pendingLog: "",
                teardown: null,
              },
            }),
          ),
      },
    },
    experimental_callHostRpc: async (call) => {
      calls.push(call);
      const machine = machines.find((entry) => entry.id === call.hostId);
      if (machine === undefined) throw new Error(`no stub for host ${call.hostId}`);
      if (!machine.answers) throw new Error(`${machine.name} is not answering`);

      if (call.method === "get_host_status") {
        return {
          localAuth: machine.localAuth,
          activeFingerprint: machine.activeFingerprint,
          updatedAt: Date.now(),
          entries: machine.entries,
          plans: {},
        };
      }
      if (call.method === "reset_cooldowns") {
        // Mirrors AccountStateStore.resetCooldowns: the cooldown and the
        // failure behind it go away, the counters stay.
        const { fingerprint } = (call.input ?? {}) as { fingerprint?: string };
        for (const [key, entry] of Object.entries(machine.entries)) {
          if (fingerprint !== undefined && fingerprint !== key) continue;
          delete entry.cooldownUntil;
          delete entry.cooldownReason;
          delete entry.errorCategory;
          entry.consecutiveFailures = 0;
        }
        return { ok: true };
      }
      throw new Error(`unexpected host rpc ${call.method}`);
    },
  });
  rigs.push(host);
  await plugin(host.bb);
  return { host, calls };
}

/**
 * The shared list: two keys with different fingerprints.
 *
 * Windows can hold a just-written `accounts.json` long enough for the store's
 * rename to fail with EPERM. The account is already in memory when that
 * happens, so a failed add only counts once the list really lacks the key.
 */
async function addAccounts(host: FakePluginHost): Promise<void> {
  await addAccount(host, "Main", MAIN_KEY);
  await addAccount(host, "Backup", BACKUP_KEY);

  const state = (await host.harness.callRpc("accounts_list", null)) as AccountsStatePayload;
  expect(
    state.accounts.filter((account) => account.source === "gui").map((account) => account.label),
  ).toEqual(["Main", "Backup"]);
}

async function addAccount(host: FakePluginHost, label: string, apiKey: string): Promise<void> {
  try {
    await host.harness.callRpc("accounts_add", { label, apiKey });
  } catch (error) {
    const state = (await host.harness.callRpc("accounts_list", null)) as AccountsStatePayload;
    const stored = state.accounts.some(
      (account) => account.fingerprint === fingerprintKey(apiKey),
    );
    if (!stored || !/EPERM|EBUSY/.test(String(error))) throw error;
  }
}

function resetCalls(calls: ExperimentalFakeHostRpcCall[]): ExperimentalFakeHostRpcCall[] {
  return calls.filter((call) => call.method === "reset_cooldowns");
}

describe("bb commandcode-api status", () => {
  it("renders the pool, the cooldowns, and the machine that would serve a turn", async () => {
    const { host } = await createRig([
      desktop({
        localAuth: {
          present: true,
          label: "yugo",
          keyPreview: "user_l...9999",
          fingerprint: LOCAL_FP,
        },
        entries: {
          [MAIN_FP]: { fingerprint: MAIN_FP, consecutiveFailures: 0, switchAwayCount: 0, successCount: 3 },
          [BACKUP_FP]: cooling({ fingerprint: BACKUP_FP }),
        },
      }),
      laptop({ answers: false }),
    ]);
    await addAccounts(host);

    const result = await host.harness.runCli(["status"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n")[0]).toMatch(
      /^commandcode-api {2}\S+ {3}strategy=failover {3}hosts=2$/,
    );
    expect(result.stdout).toContain("Accounts (shared by every machine)");
    expect(result.stdout).toMatch(/ cooling down \d+m \d+s \(rate limit\)/);
    expect(result.stdout).toContain("offline");
    expect(result.stdout).toContain("This machine (DESKTOP-36NR4UT)");
    expect(result.stdout).toContain("active: Main");
    expect(result.stdout).toContain("cmd login: present (yugo)");
    expect(result.stdout).toContain("ready 1 / cooling 1");
    // A `cmd login` key is not a list member any more: the machine line reports
    // the file, and the key joins the shared list only when it is imported.
    expect(result.stdout).not.toContain("this machine only");
    expect(result.stdout).not.toContain("user_l...9999");
    // Masked previews are fine; the keys themselves are not.
    expect(result.stdout).toContain("user_m...1111");
    for (const secret of [MAIN_KEY, BACKUP_KEY, LOCAL_KEY]) {
      expect(result.stdout).not.toContain(secret);
    }
  });

  it("calls the single machine `This machine`, without a name to disambiguate", async () => {
    const { host } = await createRig([desktop()]);
    await addAccounts(host);

    const result = await host.harness.runCli(["status"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("\nThis machine\n");
    expect(result.stdout).not.toContain("This machine (");
    // One machine has nothing to compare against, so there is no machine list.
    expect(result.stdout).not.toContain("Machines");
  });

  it("prints the accounts payload as JSON", async () => {
    const { host } = await createRig([desktop(), laptop({ answers: false })]);
    await addAccounts(host);

    const result = await host.harness.runCli(["status", "--json"]);

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as { ok: boolean; version: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.version).toBe(PACKAGE_VERSION);
    expect(accountsStatePayloadSchema.safeParse(parsed).success).toBe(true);
    expect(result.stdout).not.toContain(MAIN_KEY);
  });

  it("reports the machine `--host` names, by id or by name", async () => {
    const { host } = await createRig([desktop(), laptop()]);
    await addAccounts(host);

    for (const wanted of ["LAPTOP-CUF47NVS", "h-laptop"]) {
      const result = await host.harness.runCli(["status", "--host", wanted, "--json"]);
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout) as AccountsStatePayload;
      expect(parsed.stateHost).toEqual({ id: "h-laptop", name: "LAPTOP-CUF47NVS" });
      expect(parsed.hosts.map((view) => view.name)).toEqual(["LAPTOP-CUF47NVS"]);
    }
  });

  it("still succeeds when the machine it reports on is offline", async () => {
    const { host } = await createRig([desktop(), laptop({ answers: false })]);
    await addAccounts(host);

    const result = await host.harness.runCli(["status", "--host", "LAPTOP-CUF47NVS"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("This machine (LAPTOP-CUF47NVS)");
    expect(result.stdout).toContain(" offline");
  });
});

describe("bb commandcode-api reset", () => {
  it("clears one account's cooldown and leaves the rest cooling", async () => {
    const { host, calls } = await createRig([
      desktop({
        entries: {
          [MAIN_FP]: cooling({ fingerprint: MAIN_FP }),
          [BACKUP_FP]: cooling({ fingerprint: BACKUP_FP, cooldownReason: "budget-exceeded" }),
        },
      }),
    ]);
    await addAccounts(host);

    const result = await host.harness.runCli(["reset", "--account", "Backup"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("Cleared cooldowns for 1 account on DESKTOP-36NR4UT.\n");

    const resets = resetCalls(calls);
    expect(resets).toHaveLength(1);
    expect(resets[0]!.hostId).toBe("h-desktop");
    expect(resets[0]!.input).toMatchObject({ fingerprint: BACKUP_FP });

    const after = (await host.harness.callRpc("accounts_list", null)) as AccountsStatePayload;
    expect(after.accounts.map((account) => [account.label, account.status])).toEqual([
      ["Main", "cooldown"],
      ["Backup", "ready"],
    ]);
  });

  it("accepts a fingerprint and clears only that account", async () => {
    const { host, calls } = await createRig([
      desktop({
        entries: {
          [MAIN_FP]: cooling({ fingerprint: MAIN_FP }),
          [BACKUP_FP]: cooling({ fingerprint: BACKUP_FP }),
        },
      }),
    ]);
    await addAccounts(host);

    const result = await host.harness.runCli(["reset", "--account", MAIN_FP, "--json"]);

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      ok: boolean;
      cleared: number;
      host: { id: string; name: string };
    };
    expect(parsed).toMatchObject({ ok: true, cleared: 1, host: { name: "DESKTOP-36NR4UT" } });
    expect(resetCalls(calls)[0]!.input).toMatchObject({ fingerprint: MAIN_FP });

    const after = (await host.harness.callRpc("accounts_list", null)) as AccountsStatePayload;
    expect(after.accounts.map((account) => [account.label, account.status])).toEqual([
      ["Main", "ready"],
      ["Backup", "cooldown"],
    ]);
  });

  it("clears every account when `--account` is omitted", async () => {
    const { host, calls } = await createRig([
      desktop({
        entries: {
          [MAIN_FP]: cooling({ fingerprint: MAIN_FP }),
          [BACKUP_FP]: cooling({ fingerprint: BACKUP_FP }),
        },
      }),
    ]);
    await addAccounts(host);

    const result = await host.harness.runCli(["reset"]);

    expect(result.stdout).toBe("Cleared cooldowns for 2 accounts on DESKTOP-36NR4UT.\n");
    expect(resetCalls(calls)).toHaveLength(1);
    expect(resetCalls(calls)[0]!.input).toEqual({});

    const after = (await host.harness.callRpc("accounts_list", null)) as AccountsStatePayload;
    expect(after.accounts.map((account) => account.status)).toEqual(["ready", "ready"]);
  });

  it("asks only the machine `--host` names", async () => {
    const { host, calls } = await createRig([
      desktop({ entries: { [MAIN_FP]: cooling() } }),
      laptop({ entries: { [MAIN_FP]: cooling() } }),
    ]);
    await addAccounts(host);

    const result = await host.harness.runCli(["reset", "--host", "LAPTOP-CUF47NVS"]);

    expect(result.exitCode).toBe(0);
    expect(resetCalls(calls).map((call) => call.hostId)).toEqual(["h-laptop"]);
    expect(result.stdout).toContain("on LAPTOP-CUF47NVS.");
  });

  it("reports an offline machine without claiming its state was cleared", async () => {
    const { host } = await createRig([
      desktop({ entries: { [MAIN_FP]: cooling() } }),
      laptop({ answers: false, entries: { [MAIN_FP]: cooling() } }),
    ]);
    await addAccounts(host);

    const result = await host.harness.runCli(["reset", "--host", "LAPTOP-CUF47NVS", "--json"]);

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      ok: boolean;
      cleared: number;
      host: unknown;
      hosts: Array<{ name: string; reachable: boolean }>;
    };
    expect(parsed).toMatchObject({ ok: true, cleared: 0, host: null });
    expect(parsed.hosts).toEqual([
      { id: "h-laptop", name: "LAPTOP-CUF47NVS", reachable: false },
    ]);

    const human = await host.harness.runCli(["reset", "--host", "LAPTOP-CUF47NVS"]);
    expect(human.stdout).toBe(
      "LAPTOP-CUF47NVS is offline; cleared cooldowns for 0 accounts in the server's bookkeeping.\n",
    );
  });

  it("refuses a machine the server does not list", async () => {
    const { host } = await createRig([desktop()]);
    await addAccounts(host);

    const result = await host.harness.runCli(["reset", "--host", "nope", "--json"]);

    expect(result.exitCode).toBe(1);
    const envelope = JSON.parse(result.stdout) as {
      ok: boolean;
      error: { code: string; message: string; hint?: string };
    };
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("unknown_host");
    expect(envelope.error.message).toContain("Unknown machine");
    // The refusal has to say which names would have worked.
    expect(envelope.error.hint).toContain("DESKTOP-36NR4UT");
    expect(result.stderr).toContain("Unknown machine");
  });

  it("refuses an account the pool does not hold", async () => {
    const { host, calls } = await createRig([desktop({ entries: { [MAIN_FP]: cooling() } })]);
    await addAccounts(host);

    const result = await host.harness.runCli(["reset", "--account", "nope"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('No account matches "nope"');
    expect(result.stderr).toContain("Main");
    // Nothing was cleared on the way out.
    expect(resetCalls(calls)).toHaveLength(0);
  });
});

describe("bb commandcode-api registration", () => {
  it("registers `status` and `reset` on the plugin's CLI command", async () => {
    const { host } = await createRig([desktop()]);

    const registration = host.harness.inspection.registrations.cli;
    expect(registration?.name).toBe("commandcode-api");
    expect(registration?.commands.map((command) => command.name)).toEqual(["status", "reset"]);

    const help = await host.harness.runCli(["status", "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("bb commandcode-api status");
    expect(help.stdout).toContain("--json");
  });

  it("does nothing when the host exposes no CLI surface", () => {
    const touched: string[] = [];
    registerCommandCodeCli({
      bb: {} as BbPluginApi,
      buildAccountsPayload: async () => {
        touched.push("accounts");
        throw new Error("unused");
      },
      listHosts: async () => {
        touched.push("hosts");
        return [];
      },
      resetCooldowns: async () => {
        touched.push("reset");
        return [];
      },
    });
    expect(touched).toEqual([]);
  });

  it("raises PluginCliError for an unknown machine or account", () => {
    expect(() => resolveHost([{ id: "h1", name: "DESKTOP", connected: true }], "nope")).toThrow(
      PluginCliError,
    );
    expect(() => selectAccounts([], "nope")).toThrow(PluginCliError);
  });
});
