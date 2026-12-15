import {
  BRIDGE_REQUEST_METHODS,
  providerHealthResultSchema,
} from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeAccountIssue,
  describeAccountSource,
  describeFailureCategory,
  describePoolStatus,
} from "../src/account-presentation.js";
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

describe("describeAccountSource", () => {
  it("names the three places a key can come from", () => {
    expect(describeAccountSource("gui")).toBe("Settings");
    expect(describeAccountSource("settings")).toBe("Settings");
    expect(describeAccountSource("env")).toBe("This environment");
    expect(describeAccountSource("auth-file")).toBe("cmd login");
  });
});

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

describe("describeAccountIssue", () => {
  it("hides a ready account's badge", () => {
    expect(
      describeAccountIssue(
        { enabled: true, status: "ready", cooldownReason: null, cooldownUntil: null },
        NOW,
      ),
    ).toBeNull();
  });

  it("names a disabled account and a rejected key", () => {
    expect(
      describeAccountIssue(
        { enabled: false, status: "disabled", cooldownReason: null, cooldownUntil: null },
        NOW,
      ),
    ).toBe("Disabled");
    expect(
      describeAccountIssue(
        {
          enabled: true,
          status: "unauthorized",
          cooldownReason: "invalid key",
          cooldownUntil: NOW + 60_000,
        },
        NOW,
      ),
    ).toBe("Invalid key");
  });

  it("shows a cooldown with its reason and the seconds left", () => {
    expect(
      describeAccountIssue(
        {
          enabled: true,
          status: "cooldown",
          cooldownReason: "rate-limit",
          cooldownUntil: NOW + 200_000,
        },
        NOW,
      ),
    ).toBe("Cooling down · rate limit · 3m 20s");
  });

  it("shows an exhausted budget with the minutes left", () => {
    expect(
      describeAccountIssue(
        {
          enabled: true,
          status: "exhausted",
          cooldownReason: "budget-exceeded",
          cooldownUntil: NOW + 720_000,
        },
        NOW,
      ),
    ).toBe("Exhausted · budget · 12m");
  });

  it("keeps an unrecognised stored reason instead of dropping it", () => {
    expect(
      describeAccountIssue(
        {
          enabled: true,
          status: "cooldown",
          cooldownReason: "429 Too Many Requests",
          cooldownUntil: NOW + 30_000,
        },
        NOW,
      ),
    ).toBe("Cooling down · 429 Too Many Requests · 30s");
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
      "Missing Command Code API key (add keys in plugin settings, set COMMANDCODE_API_KEY in an environment, or run `cmd login`).",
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
      providerOptions: { includeLocalAuth: false },
    });
    const response = await harness.waitForResponse(1);
    expect(response.error).toBeUndefined();

    const result = providerHealthResultSchema.parse(response.result);
    if (!result.supported) throw new Error("provider/health reported the provider as unsupported");
    expect(result.health.statusMessage).toBe(
      "Missing Command Code API key (add keys in plugin settings, set COMMANDCODE_API_KEY in an environment, or run `cmd login`).",
    );
    expect(result.health.status).toBe("unauthenticated");
  });
});
