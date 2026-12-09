import { describe, expect, it } from "vitest";
import { orphanedSessionOnRestart } from "../src/session-gc.js";

describe("orphanedSessionOnRestart", () => {
  it("reports the previous session when BB restarts a live thread", () => {
    expect(orphanedSessionOnRestart({ providerThreadId: "ccapi_old" }, "ccapi_new")).toBe("ccapi_old");
  });

  it("reports nothing for a first start", () => {
    expect(orphanedSessionOnRestart(undefined, "ccapi_new")).toBeNull();
  });

  it("reports nothing when the same session is reused", () => {
    expect(orphanedSessionOnRestart({ providerThreadId: "ccapi_same" }, "ccapi_same")).toBeNull();
  });
});
