import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROVIDER_FORK_CAPABILITY, PROVIDER_PERMISSION_MODES } from "../src/capabilities.js";

const serverSource = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
const hostSource = readFileSync(new URL("../host.ts", import.meta.url), "utf8");

const callSites = [
  ["server.ts", serverSource],
  ["host.ts", hostSource],
] as const;

describe("shared provider capabilities", () => {
  it("declares checkpoint forks and the implemented permission modes", () => {
    expect(PROVIDER_FORK_CAPABILITY).toBe("checkpoint");
    expect([...PROVIDER_PERMISSION_MODES]).toEqual(["accept-edits", "auto", "full"]);
  });

  it("is imported by both registrations instead of written by hand", () => {
    for (const [file, source] of callSites) {
      // A hand-written value here is how the fork capability drifted once
      // already: BB enables rewind from the server registration, so a bridge
      // result that says something else leaves message edits refused.
      expect(source, file).not.toMatch(/fork:\s*"(tip|checkpoint)"/);
      // A literal array is `[` followed by an element; only the spread of the
      // shared constant (`[...PROVIDER_PERMISSION_MODES]`) may appear.
      expect(source, file).not.toMatch(/permissionModes:\s*\[(?!\s*\.\.\.)/);
      expect(source, file).toMatch(/from "\.\/src\/capabilities\.js"/);
      expect(source, file).toMatch(/fork:\s*PROVIDER_FORK_CAPABILITY/);
      expect(source, file).toMatch(/permissionModes:\s*\[\s*\.\.\.PROVIDER_PERMISSION_MODES\s*\]/);
    }
  });
});
