import { describe, expect, it } from "vitest";
import { buildRateLimitDelta } from "../src/rate-limits.js";
import { PROVIDER_ID } from "../src/constants.js";

const now = 1_800_000_000_000;

function delta(overrides: Partial<Parameters<typeof buildRateLimitDelta>[0]> = {}, status: "warning" | "blocked" = "warning") {
  return buildRateLimitDelta(
    {
      accountLabel: "Account A",
      accountKey: "sk-…abcd",
      reason: "rate limit reached",
      now,
      ...overrides,
    },
    status,
  ) as unknown as {
    kind: string;
    rateLimits: {
      kind: string;
      providerId: string;
      reachedReason: string;
      status: string;
      windows: Array<{ label: string | null; providerKey: string | null; resetsAtMs: number | null; status: string }>;
    };
  };
}

describe("buildRateLimitDelta", () => {
  it("attributes the cooldown to the provider and the account that hit it", () => {
    const d = delta();
    expect(d.kind).toBe("provider.rateLimits");
    expect(d.rateLimits.providerId).toBe(PROVIDER_ID);
    expect(d.rateLimits.reachedReason).toBe("rate limit reached");
    expect(d.rateLimits.windows).toEqual([
      { label: "Account A", providerKey: "sk-…abcd", resetsAtMs: null, status: "blocked" },
    ]);
  });

  it("turns retryAfterMs into an absolute reset time", () => {
    expect(delta({ retryAfterMs: 30_000 }).rateLimits.windows[0]?.resetsAtMs).toBe(now + 30_000);
  });

  it("leaves the reset unknown when the gateway gave no wait, or a non-positive one", () => {
    expect(delta({ retryAfterMs: null }).rateLimits.windows[0]?.resetsAtMs).toBeNull();
    expect(delta({ retryAfterMs: 0 }).rateLimits.windows[0]?.resetsAtMs).toBeNull();
    expect(delta({ retryAfterMs: -5 }).rateLimits.windows[0]?.resetsAtMs).toBeNull();
  });

  it("carries the requested provider status through", () => {
    expect(delta({}, "warning").rateLimits.status).toBe("warning");
    expect(delta({}, "blocked").rateLimits.status).toBe("blocked");
  });
});
