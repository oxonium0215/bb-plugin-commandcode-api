import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AccountStateStore,
  computeCooldownMs,
  maskApiKey,
  type AccountCandidate,
  selectCandidatesWithWait,
} from "../src/account-state.js";

function makeStore(): AccountStateStore {
  return new AccountStateStore(join(mkdtempSync(join(tmpdir(), "ccapi-acct-")), "account-state.json"));
}

function account(id: string, order = 0, apiKey = `key-${id}-0123456789`): AccountCandidate {
  return {
    id,
    fingerprint: `fp_${id}`,
    label: id,
    apiKey,
    source: "gui",
    enabled: true,
    order,
  };
}

describe("selectCandidatesWithWait", () => {
  it("returns a healthy account immediately without sleeping", async () => {
    const store = makeStore();
    const accounts = [account("a")];
    const slept: number[] = [];
    const selection = await selectCandidatesWithWait({
      accountStore: store,
      accounts,
      strategy: "failover",
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(selection.candidates.map((c) => c.id)).toEqual(["a"]);
    expect(selection.waitedMs).toBe(0);
    expect(slept).toHaveLength(0);
  });

  it("waits out a short cooldown instead of failing the turn", async () => {
    const store = makeStore();
    const accounts = [account("a")];
    let clock = 1_000_000;
    store.markFailure("fp_a", { category: "stream-disconnected", message: "socket closed" }, clock);

    const slept: number[] = [];
    const selection = await selectCandidatesWithWait({
      accountStore: store,
      accounts,
      strategy: "failover",
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
    });

    expect(slept).toHaveLength(1);
    expect(selection.candidates.map((c) => c.id)).toEqual(["a"]);
    expect(selection.waitedMs).toBeGreaterThan(0);
  });

  it("gives up instead of blocking through a long rate-limit window", async () => {
    const store = makeStore();
    const accounts = [account("a")];
    const clock = Date.now();
    store.markFailure("fp_a", { category: "rate-limit", message: "slow down" }, clock);

    const slept: number[] = [];
    const selection = await selectCandidatesWithWait({
      accountStore: store,
      accounts,
      strategy: "failover",
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });

    expect(slept).toHaveLength(0);
    expect(selection.candidates).toHaveLength(0);
    expect(selection.allCoolingDown).toBe(true);
  });

  it("stops waiting when the turn is aborted", async () => {
    const store = makeStore();
    const accounts = [account("a")];
    const controller = new AbortController();
    let clock = Date.now();
    store.markFailure("fp_a", { category: "stream-disconnected", message: "closed" }, clock);

    const selection = await selectCandidatesWithWait({
      accountStore: store,
      accounts,
      strategy: "failover",
      signal: controller.signal,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        controller.abort();
      },
    });

    expect(selection.candidates).toHaveLength(0);
  });
});

describe("msUntilNextAvailable", () => {
  it("returns null when nothing is cooling down", () => {
    const store = makeStore();
    expect(store.msUntilNextAvailable([account("a")])).toBeNull();
  });

  it("returns the soonest remaining cooldown", () => {
    const store = makeStore();
    const now = 5_000_000;
    store.markFailure("fp_a", { category: "unauthorized", message: "bad key" }, now);
    store.markFailure("fp_b", { category: "stream-disconnected", message: "closed" }, now);
    const remaining = store.msUntilNextAvailable([account("a"), account("b")], now);
    expect(remaining).not.toBeNull();
    expect(remaining).toBeLessThanOrEqual(5_000);
  });

  it("ignores disabled accounts and empty keys", () => {
    const store = makeStore();
    const now = Date.now();
    store.markFailure("fp_a", { category: "unauthorized", message: "bad key" }, now);
    expect(store.msUntilNextAvailable([{ ...account("a"), enabled: false }], now)).toBeNull();
    expect(store.msUntilNextAvailable([account("a", 0, "   ")], now)).toBeNull();
  });
});

describe("cooldown table", () => {
  it("honours a retry-after hint above the minimum", () => {
    expect(computeCooldownMs("rate-limit", 90_000, 1)).toBe(90_000);
    expect(computeCooldownMs("rate-limit", 10, 1)).toBe(3_000);
    expect(computeCooldownMs("rate-limit", Number.NaN, 1)).toBe(60_000);
  });

  it("backs off on repeated rate limits", () => {
    expect(computeCooldownMs("rate-limit", null, 1)).toBe(60_000);
    expect(computeCooldownMs("rate-limit", null, 2)).toBe(120_000);
    expect(computeCooldownMs("rate-limit", null, 9)).toBe(8 * 60_000);
  });

  it("masks keys without leaking the middle", () => {
    expect(maskApiKey("user_abcdefghijklmnop")).toBe("user_a...mnop");
    expect(maskApiKey("shortkey1")).toBe("sh...ey1");
    expect(maskApiKey("abc")).toBe("***");
    expect(maskApiKey("")).toBe("");
  });
});
