import {
  BRIDGE_REQUEST_METHODS,
  providerHealthResultSchema,
} from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeAccountRow,
  describeFailureCategory,
  describeLocalLoginRow,
  describeMachineState,
  describePoolStatus,
  poolAccountRows,
} from "../src/account-presentation.js";
import type { AccountView, HostView } from "../src/shared-contract.js";
import { experimental_providerBridge } from "../host.js";

const NOW = 1_800_000_000_000;

function poolAccount(overrides: {
  label: string;
  source?: "gui" | "settings" | "env" | "auth-file";
  status?: string;
  cooldownUntil?: number | null;
  cooldownReason?: string | null;
}) {
  return {
    label: overrides.label,
    source: overrides.source ?? ("gui" as const),
    status: overrides.status ?? "ready",
    cooldownUntil: overrides.cooldownUntil ?? null,
    cooldownReason: overrides.cooldownReason ?? null,
  };
}

/** One row of the settings list, with every field the payload carries. */
function account(overrides: Partial<AccountView> & Pick<AccountView, "id">): AccountView {
  return {
    id: overrides.id,
    label: overrides.label ?? overrides.id,
    keyPreview: overrides.keyPreview ?? "user_a...AAAA",
    fingerprint: overrides.fingerprint ?? `fp-${overrides.id}`,
    source: overrides.source ?? "gui",
    enabled: overrides.enabled ?? true,
    editable: overrides.editable ?? true,
    order: overrides.order ?? 0,
    status: overrides.status ?? "ready",
    cooldownUntil: overrides.cooldownUntil ?? null,
    cooldownReason: overrides.cooldownReason ?? null,
    lastError: overrides.lastError ?? null,
    lastUsedAt: overrides.lastUsedAt ?? null,
    lastSuccessAt: overrides.lastSuccessAt ?? null,
    successCount: overrides.successCount ?? 0,
    switchAwayCount: overrides.switchAwayCount ?? 0,
    isCurrentActive: overrides.isCurrentActive ?? false,
    planId: overrides.planId ?? null,
    planLabel: overrides.planLabel ?? null,
    accountEmail: overrides.accountEmail ?? null,
    accountHandle: overrides.accountHandle ?? null,
    hasExtraCredits: overrides.hasExtraCredits ?? false,
    fiveHourUsedUsd: overrides.fiveHourUsedUsd ?? null,
    fiveHourCapUsd: overrides.fiveHourCapUsd ?? null,
    weeklyUsedUsd: overrides.weeklyUsedUsd ?? null,
    weeklyCapUsd: overrides.weeklyCapUsd ?? null,
    monthlyUsedUsd: overrides.monthlyUsedUsd ?? null,
    monthlyCapUsd: overrides.monthlyCapUsd ?? null,
  };
}

/** One machine as the `Machine` picker receives it. */
function hostView(overrides: Partial<HostView> = {}): HostView {
  return {
    id: overrides.id ?? "h-desktop",
    name: overrides.name ?? "DESKTOP-36NR4UT",
    reachable: overrides.reachable ?? true,
    isPrimary: overrides.isPrimary ?? true,
    activeFingerprint: overrides.activeFingerprint ?? null,
    activeLabel: overrides.activeLabel ?? null,
    localAuthPresent: overrides.localAuthPresent ?? false,
    localAuthLabel: overrides.localAuthLabel ?? "yugo",
    localAuthKeyPreview: overrides.localAuthKeyPreview ?? "user_l...9999",
    readyCount: overrides.readyCount ?? 0,
    cooldownCount: overrides.cooldownCount ?? 0,
    updatedAt: overrides.updatedAt ?? NOW,
  };
}

describe("describeFailureCategory", () => {
  it("turns every gateway failure category into a readable phrase", () => {
    expect(describeFailureCategory("rate-limit")).toBe("rate limit");
    expect(describeFailureCategory("budget-exceeded")).toBe("budget");
    expect(describeFailureCategory("unauthorized")).toBe("invalid key");
    expect(describeFailureCategory("policy")).toBe("policy");
    expect(describeFailureCategory("overloaded")).toBe("overloaded");
    expect(describeFailureCategory("connection-failed")).toBe("connection");
    expect(describeFailureCategory("stream-disconnected")).toBe("stream dropped");
  });

  it("passes unknown text through and reports a missing reason as null", () => {
    expect(describeFailureCategory("429 Too Many Requests")).toBe("429 Too Many Requests");
    expect(describeFailureCategory(null)).toBeNull();
    expect(describeFailureCategory(undefined)).toBeNull();
    expect(describeFailureCategory("   ")).toBeNull();
  });
});

describe("describeAccountRow", () => {
  it("leaves a ready key unmarked", () => {
    expect(describeAccountRow({ enabled: true, status: "ready" })).toEqual({
      badge: null,
      muted: false,
    });
  });

  it("marks a rejected key and grays out a disabled one", () => {
    expect(describeAccountRow({ enabled: true, status: "unauthorized" })).toEqual({
      badge: "invalid key",
      muted: false,
    });
    // Nothing about a disabled key is being rejected; it is simply off, and the
    // row says so by fading and offering `Enable`.
    expect(describeAccountRow({ enabled: false, status: "disabled" })).toEqual({
      badge: null,
      muted: true,
    });
  });

  it("leaves a cooldown to the machine that recorded it", () => {
    // How long a cooldown still runs is that machine's own state, so the list
    // row carries none of it.
    expect(describeAccountRow({ enabled: true, status: "cooldown" })).toEqual({
      badge: null,
      muted: false,
    });
    expect(describeAccountRow({ enabled: true, status: "exhausted" })).toEqual({
      badge: null,
      muted: false,
    });
  });
});

describe("poolAccountRows", () => {
  it("drops the cmd login row, which the machine draws itself", () => {
    const rows = poolAccountRows([
      account({ id: "a", label: "Main" }),
      account({ id: "local:fp", label: "yugo", source: "auth-file", editable: false }),
      account({ id: "env-1", label: "COMMANDCODE_API_KEY", source: "env", editable: false }),
    ]);
    expect(rows.map((row) => [row.label, row.source])).toEqual([
      ["Main", "gui"],
      ["COMMANDCODE_API_KEY", "env"],
    ]);
  });

  it("keeps the pool order", () => {
    const rows = poolAccountRows([
      account({ id: "a", label: "First", order: 0 }),
      account({ id: "b", label: "Second", order: 1 }),
      account({ id: "c", label: "Third", order: 2 }),
    ]);
    expect(rows.map((row) => row.label)).toEqual(["First", "Second", "Third"]);
  });

  it("returns no rows for an empty pool", () => {
    expect(poolAccountRows([])).toEqual([]);
  });
});

describe("describeLocalLoginRow", () => {
  it("names the key the machine has to import", () => {
    expect(describeLocalLoginRow(hostView({ localAuthPresent: true }))).toEqual({
      state: "present",
      label: "yugo",
      keyPreview: "user_l...9999",
    });
  });

  it("reports a machine with no login file as missing", () => {
    expect(describeLocalLoginRow(hostView({ localAuthPresent: false }))).toEqual({
      state: "missing",
      label: null,
      keyPreview: null,
    });
  });

  it("has nothing to describe when no machine answered", () => {
    expect(describeLocalLoginRow(null)).toEqual({
      state: "missing",
      label: null,
      keyPreview: null,
    });
  });
});

describe("describeMachineState", () => {
  it("names the account that would serve a turn on that machine", () => {
    const state = describeMachineState(
      [account({ id: "a", label: "Main" })],
      hostView({ activeLabel: "Main" }),
      NOW,
    );
    expect(state.serving).toBe("Main");
    expect(state.cooling).toEqual([]);
    expect(state.invalid).toEqual([]);
  });

  it("says nothing was picked yet when the machine has no active account", () => {
    expect(describeMachineState([], hostView(), NOW).serving).toBeNull();
  });

  it("counts down each key cooling down there, with the reason", () => {
    const state = describeMachineState(
      [
        account({ id: "a", label: "Main" }),
        account({
          id: "b",
          label: "Backup",
          status: "cooldown",
          cooldownUntil: NOW + 200_000,
          cooldownReason: "rate-limit",
        }),
        // An exhausted budget is a cooldown too: the key is out until the cap
        // resets, and the reason says why.
        account({
          id: "c",
          label: "Spare",
          status: "exhausted",
          cooldownUntil: NOW + 720_000,
          cooldownReason: "budget-exceeded",
        }),
        // A stored reason with no label of its own keeps its own words.
        account({
          id: "d",
          label: "Text",
          status: "cooldown",
          cooldownUntil: NOW + 30_000,
          cooldownReason: "429 Too Many Requests",
        }),
      ],
      hostView({ activeLabel: "Main" }),
      NOW,
    );
    expect(state.cooling).toEqual([
      { label: "Backup", detail: "3m 20s (rate limit)", fingerprint: "fp-b" },
      { label: "Spare", detail: "12m (budget)", fingerprint: "fp-c" },
      { label: "Text", detail: "30s (429 Too Many Requests)", fingerprint: "fp-d" },
    ]);
  });

  it("leaves out a cooldown that already ran out", () => {
    const state = describeMachineState(
      [
        account({
          id: "b",
          label: "Backup",
          status: "cooldown",
          cooldownUntil: NOW - 1,
          cooldownReason: "rate-limit",
        }),
      ],
      hostView(),
      NOW,
    );
    expect(state.cooling).toEqual([]);
  });

  it("lists the keys the gateway rejected there", () => {
    const state = describeMachineState(
      [account({ id: "a", label: "Main", status: "unauthorized" })],
      hostView(),
      NOW,
    );
    expect(state.invalid).toEqual(["Main"]);
  });

  it("has no state to report for a machine that never answered", () => {
    expect(
      describeMachineState(
        [
          account({
            id: "b",
            label: "Backup",
            status: "cooldown",
            cooldownUntil: NOW + 60_000,
            cooldownReason: "rate-limit",
          }),
        ],
        null,
        NOW,
      ),
    ).toEqual({ serving: null, cooling: [], invalid: [] });
  });
});

describe("describePoolStatus", () => {
  it("says where a key can come from when the pool is empty", () => {
    expect(
      describePoolStatus({
        accounts: [],
        activeLabel: null,
        activePlanLabel: null,
        activeSource: null,
        nowMs: NOW,
      }),
    ).toBe(
      "Missing Command Code API key (add keys in plugin settings, set COMMANDCODE_API_KEY in an environment, or import this machine's `cmd login`).",
    );
  });

  it("names the account, its plan and its source when there is one", () => {
    expect(
      describePoolStatus({
        accounts: [poolAccount({ label: "Account 1" })],
        activeLabel: "Account 1",
        activePlanLabel: "GOAT",
        activeSource: "gui",
        nowMs: NOW,
      }),
    ).toBe("Ready (GOAT · Account 1 · settings)");
    expect(
      describePoolStatus({
        accounts: [poolAccount({ label: "Account 1" })],
        activeLabel: "Account 1",
        activePlanLabel: null,
        activeSource: "gui",
        nowMs: NOW,
      }),
    ).toBe("Ready (Account 1 · settings)");
  });

  it("counts the ready accounts and names the active one and its plans", () => {
    expect(
      describePoolStatus({
        accounts: [
          poolAccount({ label: "Account 1" }),
          poolAccount({ label: "Account 2", status: "cooldown", cooldownUntil: NOW + 60_000 }),
          poolAccount({ label: "Account 3" }),
        ],
        activeLabel: "Account 2",
        activePlanLabel: "GOAT",
        activeSource: "gui",
        nowMs: NOW,
        planLabels: ["GOAT", "Max"],
      }),
    ).toBe("Ready (2/3 ready · GOAT/Max · active: Account 2 · settings)");
  });

  it("reports the soonest cooldown when nothing in the pool is ready", () => {
    expect(
      describePoolStatus({
        accounts: [
          poolAccount({ label: "Account 1", status: "cooldown", cooldownUntil: NOW + 200_000 }),
          poolAccount({ label: "Account 2", status: "exhausted", cooldownUntil: NOW + 120_000 }),
        ],
        activeLabel: "Account 1",
        activePlanLabel: "GOAT",
        activeSource: "gui",
        nowMs: NOW,
      }),
    ).toBe("All accounts cooling down (soonest 2m)");
  });

  it("names a rejected key instead of calling it a cooldown", () => {
    expect(
      describePoolStatus({
        accounts: [
          poolAccount({
            label: "Account 1",
            status: "unauthorized",
            cooldownUntil: NOW + 3_600_000,
            cooldownReason: "invalid key",
          }),
        ],
        activeLabel: "Account 1",
        activePlanLabel: null,
        activeSource: "gui",
        nowMs: NOW,
      }),
    ).toBe("Key rejected (Account 1 · settings)");
  });
});

describe("provider/health status line", () => {
  // The environment of the test process is not the environment of a bb thread,
  // so every key source is cleared to make the pool empty on purpose.
  const keyEnvNames = [
    "COMMANDCODE_API_KEY",
    "COMMAND_CODE_API_KEY",
    "COMMANDCODE_API_KEYS",
    "COMMAND_CODE_API_KEYS",
    "COMMANDCODE_ACCOUNTS",
    "COMMANDCODE_DISABLED_FINGERPRINTS",
  ];
  const savedEnv = new Map<string, string | undefined>();
  const harnesses: Array<{ restore(): void }> = [];

  afterEach(() => {
    while (harnesses.length > 0) harnesses.pop()!.restore();
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    savedEnv.clear();
  });

  it("answers provider/health with the shared pool wording", async () => {
    for (const name of keyEnvNames) {
      savedEnv.set(name, process.env[name]);
      delete process.env[name];
    }

    const harness = experimental_createBridgeJsonRpcTestHarness(
      experimental_providerBridge.handleLine,
    );
    harnesses.push(harness);
    harness.sendRequest(1, BRIDGE_REQUEST_METHODS.providerHealth, {
      providerId: "commandcode-api",
      envVars: {},
      providerOptions: {},
    });
    const response = await harness.waitForResponse(1);
    expect(response.error).toBeUndefined();

    const result = providerHealthResultSchema.parse(response.result);
    if (!result.supported) throw new Error("provider/health reported the provider as unsupported");
    expect(result.health.statusMessage).toBe(
      "Missing Command Code API key (add keys in plugin settings, set COMMANDCODE_API_KEY in an environment, or import this machine's `cmd login`).",
    );
    expect(result.health.status).toBe("unauthenticated");
  });
});
