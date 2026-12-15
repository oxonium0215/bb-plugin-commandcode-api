import {
  createFakePluginHost,
  makeHostResponse,
  type FakePluginHost,
  type ExperimentalFakeHostRpcCall,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin, { fetchHostSnapshots } from "../server.js";
import { describeMachineOption, describeMachineSegments } from "../src/account-presentation.js";
import { fingerprintKey } from "../src/account-state.js";
import {
  accountsStatePayloadSchema,
  type AccountsStatePayload,
  type HostView,
} from "../src/shared-contract.js";

const NOW = 1_800_000_000_000;
const MAIN_KEY = "user_main_key_1111";
const MAIN_FP = fingerprintKey(MAIN_KEY);
const LOCAL_KEY = "user_local_key_9999";
const LOCAL_FP = fingerprintKey(LOCAL_KEY);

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

/** The `get_host_status` answer one host would send through its bridge. */
type HostStatusResponse = {
  localAuth: {
    present: boolean;
    label: string | null;
    keyPreview: string | null;
    fingerprint: string | null;
  };
  activeFingerprint: string | null;
  updatedAt: number;
  entries: Record<string, RuntimeEntry>;
  plans: Record<string, never>;
};

function hostStatus(overrides: Partial<HostStatusResponse> = {}): HostStatusResponse {
  return {
    localAuth: { present: false, label: null, keyPreview: null, fingerprint: null },
    activeFingerprint: null,
    updatedAt: NOW,
    entries: {},
    plans: {},
    ...overrides,
  };
}

function localLogin(): HostStatusResponse["localAuth"] {
  return {
    present: true,
    label: "yugo",
    keyPreview: "user_l...9999",
    fingerprint: LOCAL_FP,
  };
}

function entry(overrides: Partial<RuntimeEntry> = {}): RuntimeEntry {
  return {
    fingerprint: MAIN_FP,
    consecutiveFailures: 0,
    switchAwayCount: 0,
    successCount: 1,
    ...overrides,
  };
}

function machine(id: string, name: string, connected = true) {
  return makeHostResponse({
    id,
    name,
    status: connected ? "connected" : "disconnected",
    lifecycle: {
      phase: connected ? "active" : "destroyed",
      suspendedAt: null,
      message: null,
      pendingLog: "",
      teardown: null,
    },
  });
}

interface Rig {
  host: FakePluginHost;
  /** Every `get_host_status` call the server made, in order. */
  calls: ExperimentalFakeHostRpcCall[];
}

async function createRig(options: {
  hosts: ReturnType<typeof machine>[];
  status: Record<string, HostStatusResponse | Error>;
  /** What each machine's `read_local_auth` answers; a missing entry is no file. */
  localKeys?: Record<string, { apiKey: string | null; label: string | null }>;
}): Promise<Rig> {
  const calls: ExperimentalFakeHostRpcCall[] = [];
  const host = createFakePluginHost({
    pluginId: "commandcode-api",
    sdk: { hosts: { list: async () => options.hosts } },
    experimental_callHostRpc: async (call) => {
      calls.push(call);
      if (call.method === "read_local_auth") {
        const local = options.localKeys?.[call.hostId];
        if (local === undefined) {
          const answer = options.status[call.hostId];
          if (answer === undefined) throw new Error(`no stub for host ${call.hostId}`);
          if (answer instanceof Error) throw answer;
          return { apiKey: null, label: null };
        }
        return local;
      }
      const answer = options.status[call.hostId];
      if (answer === undefined) throw new Error(`no stub for host ${call.hostId}`);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  rigs.push(host);
  await plugin(host.bb);
  return { host, calls };
}

const rigs: FakePluginHost[] = [];

afterEach(async () => {
  while (rigs.length > 0) {
    await rigs.pop()!.harness.lifecycle.dispose();
  }
});

describe("accounts payload across hosts", () => {
  it("names every connected host and keeps the shared list parseable", async () => {
    const { host } = await createRig({
      hosts: [
        machine("h-desktop", "DESKTOP-36NR4UT"),
        machine("h-laptop", "LAPTOP-CUF47NVS"),
        machine("h-wsl", "WSL-Ubuntu"),
      ],
      status: {
        "h-desktop": hostStatus({
          localAuth: localLogin(),
          activeFingerprint: MAIN_FP,
          entries: { [MAIN_FP]: entry({ lastUsedAt: NOW }) },
        }),
        "h-laptop": hostStatus({
          activeFingerprint: MAIN_FP,
          entries: {
            [MAIN_FP]: entry({
              cooldownUntil: Date.now() + 60_000,
              cooldownReason: "rate-limit",
              errorCategory: "rate-limit",
              consecutiveFailures: 1,
              successCount: 0,
            }),
          },
        }),
        "h-wsl": new Error("host worker is not running"),
      },
    });

    // The list is shared, so one key added once serves every machine.
    await host.harness.callRpc("accounts_add", { label: "Main", apiKey: MAIN_KEY });
    const payload = await host.harness.callRpc("accounts_list", null);

    const parsed = accountsStatePayloadSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const state = parsed.data;

    expect(state.stateHost).toEqual({ id: "h-desktop", name: "DESKTOP-36NR4UT" });
    expect(state.hostConnected).toBe(true);
    expect(state.hosts.map((view) => [view.name, view.reachable, view.isPrimary])).toEqual([
      ["DESKTOP-36NR4UT", true, true],
      ["LAPTOP-CUF47NVS", true, false],
      ["WSL-Ubuntu", false, false],
    ]);

    const [desktop, laptop, wsl] = state.hosts;
    expect(desktop).toMatchObject({
      localAuthPresent: true,
      localAuthLabel: "yugo",
      localAuthKeyPreview: "user_l...9999",
      activeFingerprint: MAIN_FP,
      activeLabel: "Main",
      readyCount: 1,
      cooldownCount: 0,
      updatedAt: NOW,
    });
    expect(laptop).toMatchObject({
      localAuthPresent: false,
      activeLabel: "Main",
      readyCount: 0,
      cooldownCount: 1,
    });
    expect(wsl).toMatchObject({
      activeFingerprint: null,
      activeLabel: null,
      localAuthPresent: false,
      readyCount: 0,
      cooldownCount: 0,
      updatedAt: null,
    });

    // The account rows still report the primary host's state, as before. The
    // machine's own `cmd login` key is no longer one of them: it reaches the
    // list only when it is imported, and the machine reports it separately.
    expect(state.accounts.map((account) => [account.label, account.status])).toEqual([
      ["Main", "ready"],
    ]);
    expect(state.accounts[0]!.isCurrentActive).toBe(true);
  });

  it("keeps an unreachable host in the list and reports the first host that answered", async () => {
    const { host } = await createRig({
      hosts: [machine("h-wsl", "WSL-Ubuntu"), machine("h-desktop", "DESKTOP-36NR4UT")],
      status: {
        "h-wsl": new Error("timed out"),
        "h-desktop": hostStatus({ localAuth: localLogin() }),
      },
    });

    const payload = (await host.harness.callRpc("accounts_list", null)) as AccountsStatePayload;
    expect(payload.hosts.map((view) => view.name)).toEqual(["WSL-Ubuntu", "DESKTOP-36NR4UT"]);
    expect(payload.hosts[0]).toMatchObject({ reachable: false, isPrimary: false });
    expect(payload.hosts[1]).toMatchObject({ reachable: true, isPrimary: true });
    expect(payload.stateHost).toEqual({ id: "h-desktop", name: "DESKTOP-36NR4UT" });
  });

  it("falls back to the server's own state when no host answers", async () => {
    const { host } = await createRig({
      hosts: [machine("h-desktop", "DESKTOP-36NR4UT")],
      status: { "h-desktop": new Error("host worker is not running") },
    });
    await host.harness.callRpc("accounts_add", { label: "Main", apiKey: MAIN_KEY });

    const payload = (await host.harness.callRpc("accounts_list", null)) as AccountsStatePayload;
    expect(payload.stateHost).toBeNull();
    expect(payload.hostConnected).toBe(false);
    expect(payload.runtimeUpdatedAt).toBeNull();
    expect(payload.hosts).toHaveLength(1);
    expect(payload.hosts[0]).toMatchObject({
      name: "DESKTOP-36NR4UT",
      reachable: false,
      isPrimary: false,
      readyCount: 0,
      localAuthPresent: false,
    });
    // The shared list still renders; nothing is cooling down in the server's
    // own bookkeeping, and no machine claims the key as active.
    expect(payload.accounts.map((account) => [account.label, account.status])).toEqual([
      ["Main", "ready"],
    ]);
    expect(payload.accounts[0]!.isCurrentActive).toBe(false);
  });
});

describe("fetchHostSnapshots", () => {
  it("asks only the primary host to refresh plans", async () => {
    const calls: Array<{ hostId: string; refreshPlans: boolean }> = [];
    const runs = await fetchHostSnapshots(
      {
        listHosts: async () => [
          { id: "h-desktop", name: "DESKTOP-36NR4UT", connected: true },
          { id: "h-laptop", name: "LAPTOP-CUF47NVS", connected: true },
          { id: "h-wsl", name: "WSL-Ubuntu", connected: false },
        ],
        status: async (hostId, args) => {
          calls.push({ hostId, refreshPlans: args.refreshPlans });
          return {
            hostConnected: true,
            localAuth: null,
            activeFingerprint: null,
            updatedAt: NOW,
            entries: {},
            plans: {},
          };
        },
      },
      { baseURL: "https://api.commandcode.ai", refreshPlans: true },
    );

    // A disconnected host is not asked at all, and only the host the payload
    // reports on pays for the network round trip.
    expect(calls).toEqual([
      { hostId: "h-desktop", refreshPlans: false },
      { hostId: "h-laptop", refreshPlans: false },
      { hostId: "h-desktop", refreshPlans: true },
    ]);
    expect(runs.map((run) => [run.id, run.reachable])).toEqual([
      ["h-desktop", true],
      ["h-laptop", true],
    ]);
  });

  it("moves the plan refresh to the first host that answers", async () => {
    const calls: Array<{ hostId: string; refreshPlans: boolean }> = [];
    const runs = await fetchHostSnapshots(
      {
        listHosts: async () => [
          { id: "h-desktop", name: "DESKTOP-36NR4UT", connected: true },
          { id: "h-laptop", name: "LAPTOP-CUF47NVS", connected: true },
        ],
        status: async (hostId, args) => {
          calls.push({ hostId, refreshPlans: args.refreshPlans });
          if (hostId === "h-desktop") throw new Error("timed out");
          return {
            hostConnected: true,
            localAuth: null,
            activeFingerprint: null,
            updatedAt: NOW,
            entries: {},
            plans: {},
          };
        },
      },
      { baseURL: "https://api.commandcode.ai", refreshPlans: true },
    );

    expect(calls).toEqual([
      { hostId: "h-desktop", refreshPlans: false },
      { hostId: "h-laptop", refreshPlans: false },
      { hostId: "h-laptop", refreshPlans: true },
    ]);
    expect(runs.map((run) => [run.id, run.reachable])).toEqual([
      ["h-desktop", false],
      ["h-laptop", true],
    ]);
  });

  it("asks no host to refresh plans unless the caller does", async () => {
    const calls: Array<{ hostId: string; refreshPlans: boolean }> = [];
    await fetchHostSnapshots(
      {
        listHosts: async () => [{ id: "h-desktop", name: "DESKTOP-36NR4UT", connected: true }],
        status: async (hostId, args) => {
          calls.push({ hostId, refreshPlans: args.refreshPlans });
          return {
            hostConnected: true,
            localAuth: null,
            activeFingerprint: null,
            updatedAt: NOW,
            entries: {},
            plans: {},
          };
        },
      },
      { baseURL: "https://api.commandcode.ai" },
    );
    expect(calls).toEqual([{ hostId: "h-desktop", refreshPlans: false }]);
  });
});

describe("accounts_host_state", () => {
  it("re-reads one host and keeps the shared list", async () => {
    const { host, calls } = await createRig({
      hosts: [machine("h-desktop", "DESKTOP-36NR4UT"), machine("h-laptop", "LAPTOP-CUF47NVS")],
      status: {
        "h-desktop": hostStatus({ localAuth: localLogin(), activeFingerprint: LOCAL_FP }),
        "h-laptop": hostStatus({ activeFingerprint: MAIN_FP }),
      },
    });
    await host.harness.callRpc("accounts_add", { label: "Main", apiKey: MAIN_KEY });
    calls.length = 0;

    const payload = (await host.harness.callRpc("accounts_host_state", {
      hostId: "h-laptop",
    })) as AccountsStatePayload;

    expect(payload.stateHost).toEqual({ id: "h-laptop", name: "LAPTOP-CUF47NVS" });
    expect(payload.hosts.map((view) => [view.id, view.isPrimary, view.activeLabel])).toEqual([
      ["h-laptop", true, "Main"],
    ]);
    // Only the picked machine is asked, and the shared list is unchanged.
    expect(calls.map((call) => call.hostId)).toEqual(["h-laptop"]);
    expect(payload.accounts.map((account) => [account.label, account.isCurrentActive])).toEqual([
      ["Main", true],
    ]);
    expect(accountsStatePayloadSchema.safeParse(payload).success).toBe(true);
  });

  it("treats a disconnected host as unreachable instead of failing", async () => {
    const { host } = await createRig({
      hosts: [machine("h-wsl", "WSL-Ubuntu", false)],
      status: {},
    });

    const payload = (await host.harness.callRpc("accounts_host_state", {
      hostId: "h-wsl",
    })) as AccountsStatePayload;
    expect(payload.stateHost).toBeNull();
    expect(payload.hostConnected).toBe(false);
    expect(payload.hosts[0]).toMatchObject({ id: "h-wsl", reachable: false, isPrimary: false });
  });

  it("rejects a host id bb does not list", async () => {
    const { host } = await createRig({
      hosts: [machine("h-desktop", "DESKTOP-36NR4UT")],
      status: { "h-desktop": hostStatus() },
    });

    await expect(
      host.harness.callRpc("accounts_host_state", { hostId: "h-unknown" }),
    ).rejects.toThrow(/Unknown host/);
  });
});

describe("accounts_import_local", () => {
  it("copies this machine's cmd login into the shared list", async () => {
    const { host } = await createRig({
      hosts: [machine("h-desktop", "DESKTOP-36NR4UT")],
      status: { "h-desktop": hostStatus({ localAuth: localLogin() }) },
      localKeys: { "h-desktop": { apiKey: LOCAL_KEY, label: "yugo" } },
    });

    const payload = (await host.harness.callRpc("accounts_import_local", {
      hostId: "h-desktop",
    })) as AccountsStatePayload;

    expect(accountsStatePayloadSchema.safeParse(payload).success).toBe(true);
    // The imported key is a list member like any other: stored, editable, and
    // drawn from the list rather than from the machine that has the file.
    expect(payload.accounts.map((account) => [account.label, account.source, account.keyPreview])).toEqual([
      ["yugo", "gui", "user_l...9999"],
    ]);
    expect(payload.accounts[0]!.fingerprint).toBe(LOCAL_FP);
  });

  it("treats a second import of the same key as the same success", async () => {
    const { host } = await createRig({
      hosts: [machine("h-desktop", "DESKTOP-36NR4UT")],
      status: { "h-desktop": hostStatus({ localAuth: localLogin() }) },
      localKeys: { "h-desktop": { apiKey: LOCAL_KEY, label: "yugo" } },
    });

    await host.harness.callRpc("accounts_import_local", { hostId: "h-desktop" });
    const again = (await host.harness.callRpc("accounts_import_local", {
      hostId: "h-desktop",
    })) as AccountsStatePayload;

    expect(again.accounts.map((account) => [account.label, account.fingerprint])).toEqual([
      ["yugo", LOCAL_FP],
    ]);
  });

  it("names a key cmd login saved without a user name after its machine", async () => {
    const { host } = await createRig({
      hosts: [machine("h-desktop", "DESKTOP-36NR4UT")],
      status: { "h-desktop": hostStatus() },
      localKeys: { "h-desktop": { apiKey: LOCAL_KEY, label: null } },
    });

    const payload = (await host.harness.callRpc("accounts_import_local", {
      hostId: "h-desktop",
    })) as AccountsStatePayload;

    expect(payload.accounts.map((account) => account.label)).toEqual(["cmd login (DESKTOP-36NR4UT)"]);
  });

  it("refuses a machine with no cmd login", async () => {
    const { host } = await createRig({
      hosts: [machine("h-desktop", "DESKTOP-36NR4UT")],
      status: { "h-desktop": hostStatus() },
      localKeys: { "h-desktop": { apiKey: null, label: null } },
    });

    await expect(
      host.harness.callRpc("accounts_import_local", { hostId: "h-desktop" }),
    ).rejects.toThrow(/This machine has no cmd login\./);
    const payload = (await host.harness.callRpc("accounts_list", null)) as AccountsStatePayload;
    expect(payload.accounts).toEqual([]);
  });

  it("refuses a machine that did not answer", async () => {
    const { host } = await createRig({
      hosts: [machine("h-desktop", "DESKTOP-36NR4UT"), machine("h-wsl", "WSL-Ubuntu")],
      status: {
        "h-desktop": hostStatus(),
        "h-wsl": new Error("host worker is not running"),
      },
    });

    await expect(
      host.harness.callRpc("accounts_import_local", { hostId: "h-wsl" }),
    ).rejects.toThrow(/did not answer/);
  });
});

function hostView(overrides: {
  name: string;
  reachable?: boolean;
  isPrimary?: boolean;
  readyCount?: number;
  localAuthPresent?: boolean;
}) {
  return {
    name: overrides.name,
    reachable: overrides.reachable ?? true,
    isPrimary: overrides.isPrimary ?? false,
    readyCount: overrides.readyCount ?? 0,
    localAuthPresent: overrides.localAuthPresent ?? false,
  };
}

describe("describeMachineSegments", () => {
  it("marks the primary segment so the screen can point at it", () => {
    const segments = describeMachineSegments([
      hostView({ name: "DESKTOP-36NR4UT", isPrimary: true, readyCount: 1 }),
      hostView({ name: "WSL-Ubuntu" }),
    ]);
    expect(segments.map((segment) => [segment.name, segment.detail, segment.status, segment.primary])).toEqual([
      ["DESKTOP-36NR4UT", "✓ shared", "ready", true],
      ["WSL-Ubuntu", "✕ no key", "no-key", false],
    ]);
  });

  it("does not call a machine ready for its own login alone", () => {
    const [segment] = describeMachineSegments([
      hostView({ name: "LAPTOP-CUF47NVS", localAuthPresent: true, readyCount: 0 }),
    ]);
    expect(segment.detail).toBe("✕ no key · cmd login");
    expect(segment.status).toBe("no-key");
  });

  it("marks a machine with no key at all without adding advice", () => {
    const [segment] = describeMachineSegments([hostView({ name: "WSL-Ubuntu" })]);
    expect(segment.detail).toBe("✕ no key");
    expect(segment.status).toBe("no-key");
  });
});

/** A whole `HostView`, which the picker labels take and the segments do not. */
function hostRow(overrides: Partial<HostView> = {}): HostView {
  return {
    id: overrides.id ?? "h-desktop",
    name: overrides.name ?? "DESKTOP-36NR4UT",
    reachable: overrides.reachable ?? true,
    isPrimary: overrides.isPrimary ?? false,
    activeFingerprint: overrides.activeFingerprint ?? null,
    activeLabel: overrides.activeLabel ?? null,
    localAuthPresent: overrides.localAuthPresent ?? false,
    localAuthLabel: overrides.localAuthLabel ?? null,
    localAuthKeyPreview: overrides.localAuthKeyPreview ?? null,
    readyCount: overrides.readyCount ?? 0,
    cooldownCount: overrides.cooldownCount ?? 0,
    updatedAt: overrides.updatedAt ?? NOW,
  };
}

describe("describeMachineOption", () => {
  it("names the shared list, not a login that still has to be imported", () => {
    expect(
      describeMachineOption(
        hostRow({ name: "DESKTOP-36NR4UT", isPrimary: true, readyCount: 1, localAuthPresent: true }),
      ),
    ).toBe("DESKTOP-36NR4UT · shared");
  });

  it("says a machine with only its own login has no key, and names the login", () => {
    expect(describeMachineOption(hostRow({ name: "LAPTOP-CUF47NVS", localAuthPresent: true }))).toBe(
      "LAPTOP-CUF47NVS · no key · cmd login",
    );
  });

  it("says a reachable machine has no key", () => {
    expect(describeMachineOption(hostRow({ name: "WSL-Ubuntu" }))).toBe("WSL-Ubuntu · no key");
  });

  it("says a machine that did not answer is offline", () => {
    expect(
      describeMachineOption(
        hostRow({ name: "WSL-Ubuntu", reachable: false, localAuthPresent: true, readyCount: 2 }),
      ),
    ).toBe("WSL-Ubuntu · offline");
  });
});
