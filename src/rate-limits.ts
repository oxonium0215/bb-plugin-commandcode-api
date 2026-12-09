import type { ThreadDelta } from "@get-bb/plugin-sdk/provider-bridge";
import { PROVIDER_ID } from "./constants.js";

/**
 * One account hit its limit, so BB can render the cooldown instead of leaving
 * a silent account switch in the log.
 */
export interface RateLimitSignal {
  /** Account label as the user sees it. */
  accountLabel: string;
  /** Already masked; rate-limit surfaces are shown in the UI. */
  accountKey: string;
  reason: string;
  /** How long the gateway said to wait, when it said. */
  retryAfterMs?: number | null;
  now?: number;
}

export type RateLimitStatus = "warning" | "blocked";

export function buildRateLimitDelta(signal: RateLimitSignal, status: RateLimitStatus): ThreadDelta {
  const now = signal.now ?? Date.now();
  const resetsAtMs =
    typeof signal.retryAfterMs === "number" && signal.retryAfterMs > 0 ? now + signal.retryAfterMs : null;

  return {
    kind: "provider.rateLimits",
    rateLimits: {
      // Command Code reports limits per account rather than as a subscription
      // window, so the shape stays `unknown` and the account rides in `windows`.
      kind: "unknown",
      overageReason: null,
      overageStatus: null,
      providerId: PROVIDER_ID,
      reachedReason: signal.reason,
      status,
      windows: [
        {
          label: signal.accountLabel,
          providerKey: signal.accountKey,
          resetsAtMs,
          status: "blocked",
        },
      ],
    },
  } as ThreadDelta;
}
