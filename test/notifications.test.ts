import { describe, expect, it, vi } from "vitest";
import { handleBridgeNotification, type BridgeNotificationDeps } from "../src/notifications.js";

function makeDeps(overrides: Partial<BridgeNotificationDeps> = {}): BridgeNotificationDeps {
  return {
    cancelTurn: vi.fn(() => true),
    sessionReplaced: vi.fn(),
    log: vi.fn(),
    ...overrides,
  };
}

describe("handleBridgeNotification", () => {
  it("cancels the turn BB names", () => {
    const deps = makeDeps();
    const handled = handleBridgeNotification(
      { method: "notifications/cancelled", params: { requestId: 42 } },
      deps,
    );

    expect(handled).toBe(true);
    expect(deps.cancelTurn).toHaveBeenCalledWith(42);
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("Cancelled turn 42"));
  });

  it("cancels the active turn when BB sends no request id", () => {
    const deps = makeDeps();
    handleBridgeNotification({ method: "notifications/cancelled", params: {} }, deps);
    expect(deps.cancelTurn).toHaveBeenCalledWith(undefined);
  });

  it("reports when a cancel arrived with nothing running", () => {
    const deps = makeDeps({ cancelTurn: vi.fn(() => false) });
    handleBridgeNotification({ method: "notifications/cancelled", params: { requestId: "r1" } }, deps);
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("nothing was running"));
  });

  it("forwards a session replacement with its context-lost flag", () => {
    const deps = makeDeps();
    const handled = handleBridgeNotification(
      {
        method: "session/replaced",
        params: { threadId: "thr_1", providerThreadId: "ccapi_1", reason: "archived", contextLost: true },
      },
      deps,
    );

    expect(handled).toBe(true);
    expect(deps.sessionReplaced).toHaveBeenCalledWith({
      threadId: "thr_1",
      providerThreadId: "ccapi_1",
      reason: "archived",
      contextLost: true,
    });
  });

  it("defaults contextLost to false rather than dropping history", () => {
    const deps = makeDeps();
    handleBridgeNotification({ method: "session/replaced", params: { threadId: "thr_1" } }, deps);
    expect(deps.sessionReplaced).toHaveBeenCalledWith({ threadId: "thr_1", contextLost: false });
  });

  it("logs BB errors and malformed payloads instead of throwing", () => {
    const deps = makeDeps();
    handleBridgeNotification({ method: "error", params: { kind: "authRequired", message: "key expired" } }, deps);
    expect(deps.log).toHaveBeenCalledWith("BB reported an error: authRequired: key expired");

    handleBridgeNotification({ method: "notifications/cancelled", params: { requestId: { bad: true } } }, deps);
    expect(deps.cancelTurn).not.toHaveBeenCalled();

    handleBridgeNotification({ method: "session/replaced", params: 5 as unknown }, deps);
    expect(deps.sessionReplaced).not.toHaveBeenCalled();
  });

  it("ignores methods it does not own", () => {
    const deps = makeDeps();
    expect(handleBridgeNotification({ method: "thread/identity", params: {} }, deps)).toBe(false);
    expect(deps.cancelTurn).not.toHaveBeenCalled();
  });
});
