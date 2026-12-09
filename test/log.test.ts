import { describe, expect, it } from "vitest";
import { describeError } from "../src/log.js";

describe("describeError", () => {
  it("uses an Error's message", () => {
    expect(describeError(new Error("boom"))).toBe("boom");
  });

  it("keeps a JSON-RPC error object readable", () => {
    expect(describeError({ code: -32602, message: "Invalid params" })).toBe("Invalid params code=-32602");
  });

  it("appends serialised error data when the bridge sends any", () => {
    expect(describeError({ code: 1, message: "bad", data: { path: "x" } })).toBe('bad code=1 {"path":"x"}');
  });

  it("falls back to JSON for objects with nothing recognisable, and to a string otherwise", () => {
    expect(describeError({ weird: true })).toBe('{"weird":true}');
    expect(describeError("plain")).toBe("plain");
    expect(describeError(undefined)).toBe("undefined");
  });
});
