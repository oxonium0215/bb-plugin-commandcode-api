import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkWriteBoundary, type WriteBoundary } from "../src/tools.js";

const cwd = resolve("/work/repo");
const inside = join(cwd, "src", "a.ts");
const outside = resolve(cwd, "..", "other", "b.ts");

function boundary(overrides: Partial<WriteBoundary> = {}): WriteBoundary {
  return { cwd, permissionMode: "accept-edits", extraRoots: [], ...overrides };
}

describe("checkWriteBoundary", () => {
  it("allows a path inside the workspace, even one that does not exist yet", () => {
    expect(checkWriteBoundary(boundary(), inside)).toBeNull();
    expect(checkWriteBoundary(boundary(), join(cwd, "deep", "new", "dir", "x.ts"))).toBeNull();
    expect(checkWriteBoundary(boundary(), cwd)).toBeNull();
  });

  it("denies a path outside the workspace and says why", () => {
    expect(checkWriteBoundary(boundary(), outside)).toBe(
      `Permission denied: "${outside}" is outside the writable roots (${cwd}) in accept-edits mode.`,
    );
  });

  it("allows a path under an extra writable root and nothing else", () => {
    const shared = resolve(cwd, "..", "shared");
    const extra = boundary({ extraRoots: [shared] });

    expect(checkWriteBoundary(extra, join(shared, "notes.md"))).toBeNull();
    expect(checkWriteBoundary(extra, inside)).toBeNull();
    expect(checkWriteBoundary(extra, outside)).toContain("Permission denied:");
  });

  it("allows anything in full mode", () => {
    expect(checkWriteBoundary(boundary({ permissionMode: "full" }), outside)).toBeNull();
  });

  it("allows anything when the scope is full", () => {
    expect(checkWriteBoundary(boundary({ permissionScope: "full" }), outside)).toBeNull();
  });

  it("keeps the boundary for the other scopes", () => {
    expect(checkWriteBoundary(boundary({ permissionScope: "workspace" }), outside)).toContain(
      "Permission denied:",
    );
  });

  it("keeps the boundary for accept-edits in the workspace scope", () => {
    // The real union member: only `full`/`full` lifts the boundary, so a
    // narrowed scope must not turn into a blanket allow.
    const acceptEdits = boundary({ permissionMode: "accept-edits", permissionScope: "workspace" });

    expect(checkWriteBoundary(acceptEdits, outside)).toBe(
      `Permission denied: "${outside}" is outside the writable roots (${cwd}) in accept-edits mode.`,
    );
    expect(checkWriteBoundary(acceptEdits, inside)).toBeNull();
  });
});
