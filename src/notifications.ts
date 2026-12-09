import { z } from "zod";

/** Inbound bridge notifications this provider acts on. */
export const BRIDGE_NOTIFICATION_METHOD = {
  cancelled: "notifications/cancelled",
  sessionReplaced: "session/replaced",
  error: "error",
} as const;

const cancelledSchema = z
  .object({
    requestId: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

const sessionReplacedSchema = z
  .object({
    threadId: z.string().optional(),
    providerThreadId: z.string().nullable().optional(),
    reason: z.string().optional(),
    contextLost: z.boolean().optional(),
  })
  .passthrough();

const errorSchema = z
  .object({
    message: z.string().optional(),
    kind: z.string().optional(),
  })
  .passthrough();

export interface SessionReplacedInfo {
  threadId?: string;
  providerThreadId?: string | null;
  reason?: string;
  contextLost: boolean;
}

export interface BridgeNotificationDeps {
  /** Stops the turn with this request id, or the active turn when it is absent. */
  cancelTurn(requestId: string | number | undefined): boolean;
  /** BB replaced the underlying session; `contextLost` means the history is gone. */
  sessionReplaced(info: SessionReplacedInfo): void;
  log(message: string): void;
}

/**
 * Applies an inbound bridge notification. Returns true when the method was one
 * this provider handles, so the caller can ignore the rest silently.
 */
export function handleBridgeNotification(
  message: { method?: unknown; params?: unknown },
  deps: BridgeNotificationDeps,
): boolean {
  const method = typeof message.method === "string" ? message.method : "";

  if (method === BRIDGE_NOTIFICATION_METHOD.cancelled) {
    const parsed = cancelledSchema.safeParse(message.params ?? {});
    if (!parsed.success) {
      deps.log(`Ignoring malformed ${method}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
      return true;
    }
    const stopped = deps.cancelTurn(parsed.data.requestId);
    deps.log(
      stopped
        ? `Cancelled turn ${parsed.data.requestId ?? "(active)"} on request from BB`
        : `BB cancelled ${parsed.data.requestId ?? "a turn"} but nothing was running`,
    );
    return true;
  }

  if (method === BRIDGE_NOTIFICATION_METHOD.sessionReplaced) {
    const parsed = sessionReplacedSchema.safeParse(message.params ?? {});
    if (!parsed.success) {
      deps.log(`Ignoring malformed ${method}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
      return true;
    }
    deps.sessionReplaced({
      ...(parsed.data.threadId ? { threadId: parsed.data.threadId } : {}),
      ...(parsed.data.providerThreadId !== undefined
        ? { providerThreadId: parsed.data.providerThreadId }
        : {}),
      ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
      contextLost: parsed.data.contextLost === true,
    });
    return true;
  }

  if (method === BRIDGE_NOTIFICATION_METHOD.error) {
    const parsed = errorSchema.safeParse(message.params ?? {});
    const detail = parsed.success ? parsed.data : {};
    deps.log(`BB reported an error: ${detail.kind ?? "error"}: ${detail.message ?? "(no message)"}`);
    return true;
  }

  return false;
}
