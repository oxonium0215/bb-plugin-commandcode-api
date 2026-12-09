import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  readApprovalResolution,
  resolveEscalationPolicy,
  SessionGrantStore,
  grantRootsForAnswer,
} from "../src/approvals.js";
import { checkWriteBoundary, resolveWriteBoundary, type WriteBoundary } from "../src/tools.js";

const cwd = resolve("/work/repo");
const inside = join(cwd, "src", "a.ts");
const outside = resolve(cwd, "..", "other", "b.ts");

function boundary(overrides: Partial<WriteBoundary> = {}): WriteBoundary {
  return { cwd, permissionMode: "auto", permissionScope: "workspace", extraRoots: [], ...overrides };
}

describe("resolveEscalationPolicy", () => {
  it("prompts only when BB's runtime policy says ask", () => {
    expect(resolveEscalationPolicy({ permissionMode: "auto", permissionScope: "workspace", permissionEscalation: "ask" })).toBe("ask");
  });

  it("keeps refusing when the policy says deny", () => {
    expect(resolveEscalationPolicy({ permissionMode: "auto", permissionScope: "workspace", permissionEscalation: "deny" })).toBe("deny");
  });

  it("treats a missing policy as deny, not as consent", () => {
    expect(resolveEscalationPolicy({ permissionMode: "accept-edits", permissionScope: "workspace" })).toBe("deny");
    expect(resolveEscalationPolicy({})).toBe("deny");
  });

  it("never prompts in full mode, where the boundary is already lifted", () => {
    expect(resolveEscalationPolicy({ permissionMode: "full", permissionScope: "full", permissionEscalation: "ask" })).toBe("deny");
  });
});

describe("readApprovalResolution", () => {
  it("reads the two allow decisions and their granted roots", () => {
    expect(readApprovalResolution({ decision: "allow_once", grantedPermissions: null })).toEqual({
      decision: "allow_once",
      writeRoots: [],
    });
    expect(
      readApprovalResolution({
        decision: "allow_for_session",
        grantedPermissions: { fileSystem: { write: ["/work/other"] }, network: null },
      }),
    ).toEqual({ decision: "allow_for_session", writeRoots: ["/work/other"] });
  });

  it("fails closed on a denial, an unknown decision, or a non-approval answer", () => {
    expect(readApprovalResolution({ decision: "deny" }).decision).toBe("deny");
    expect(readApprovalResolution({ decision: "allow_forever" }).decision).toBe("deny");
    expect(readApprovalResolution({ kind: "user_answer", answers: {} }).decision).toBe("deny");
    expect(readApprovalResolution(null).decision).toBe("deny");
    expect(readApprovalResolution("allow").decision).toBe("deny");
  });
});

describe("grantRootsForAnswer", () => {
  it("uses BB's roots when it names them", () => {
    const roots = grantRootsForAnswer({ decision: "allow_for_session", writeRoots: ["/work/other"] }, outside);
    expect(roots).toEqual([resolve("/work/other")]);
  });

  it("falls back to the granted file's directory, never the file itself", () => {
    expect(grantRootsForAnswer({ decision: "allow_for_session", writeRoots: [] }, outside)).toEqual([
      resolve(cwd, "..", "other"),
    ]);
  });

  it("grants nothing for a one-off approval", () => {
    expect(grantRootsForAnswer({ decision: "allow_once", writeRoots: [] }, outside)).toEqual([]);
  });
});

describe("SessionGrantStore", () => {
  it("remembers roots per thread and covers their descendants only", () => {
    const store = new SessionGrantStore();
    store.add("thr_a", [resolve("/work/shared")]);

    expect(store.covers("thr_a", resolve("/work/shared/notes.md"))).toBe(true);
    expect(store.covers("thr_a", resolve("/work/shared"))).toBe(true);
    expect(store.covers("thr_a", resolve("/work/sharedness/x"))).toBe(false);
    expect(store.covers("thr_b", resolve("/work/shared/notes.md"))).toBe(false);

    store.clear("thr_a");
    expect(store.list("thr_a")).toEqual([]);
  });
});

describe("resolveWriteBoundary", () => {
  const escalation = (decision: "allow_once" | "allow_for_session" | "deny", failure?: string) => {
    const seen: Array<{ reason: string; itemId: string; path?: string; command?: string }> = [];
    const granted: string[] = [];
    return {
      seen,
      granted,
      value: {
        request: async (args: { reason: string; itemId: string; path?: string; command?: string }) => {
          seen.push(args);
          return failure === undefined ? { decision } : { decision, failure };
        },
        grant: (root: string) => granted.push(root),
        itemId: "tool_call_1",
        grantRoot: resolve(cwd, "..", "other"),
      },
    };
  };

  it("does not ask when the write is inside the workspace", async () => {
    const ask = escalation("deny");
    expect(await resolveWriteBoundary({ boundary: boundary(), absPath: inside, escalation: ask.value })).toBeNull();
    expect(ask.seen).toEqual([]);
  });

  it("refuses outside the workspace when the turn cannot prompt", async () => {
    expect(await resolveWriteBoundary({ boundary: boundary(), absPath: outside })).toBe(
      checkWriteBoundary(boundary(), outside),
    );
  });

  it("asks with the refusal text and proceeds on allow_once", async () => {
    const ask = escalation("allow_once");
    expect(await resolveWriteBoundary({ boundary: boundary(), absPath: outside, escalation: ask.value })).toBeNull();
    expect(ask.seen).toEqual([
      { reason: checkWriteBoundary(boundary(), outside), itemId: "tool_call_1", path: outside },
    ]);
    expect(ask.granted).toEqual([]);
  });

  it("records the granted root on allow_for_session", async () => {
    const ask = escalation("allow_for_session");
    expect(await resolveWriteBoundary({ boundary: boundary(), absPath: outside, escalation: ask.value })).toBeNull();
    expect(ask.granted).toEqual([resolve(cwd, "..", "other")]);
  });

  it("returns the refusal with the denial appended when BB refuses", async () => {
    const ask = escalation("deny");
    const message = await resolveWriteBoundary({ boundary: boundary(), absPath: outside, escalation: ask.value });
    expect(message).toBe(`${checkWriteBoundary(boundary(), outside)} BB declined the approval request.`);
    expect(ask.granted).toEqual([]);
  });

  it("spells out the bridge error when the request itself failed", async () => {
    const ask = escalation("deny", "Invalid params");
    const message = await resolveWriteBoundary({ boundary: boundary(), absPath: outside, escalation: ask.value });
    expect(message).toBe(`${checkWriteBoundary(boundary(), outside)} BB rejected the approval request: Invalid params`);
  });

  it("asks about the command, not the cwd, for bash", async () => {
    const ask = escalation("allow_once");
    const runCwd = resolve(cwd, "..", "elsewhere");
    await resolveWriteBoundary({
      boundary: boundary(),
      absPath: runCwd,
      escalation: { ...ask.value, command: "npm publish", grantRoot: runCwd },
    });
    expect(ask.seen[0]).toMatchObject({ command: "npm publish", itemId: "tool_call_1" });
    expect(ask.seen[0]?.path).toBeUndefined();
  });

  it("honours a session grant on later calls without asking again", async () => {
    const store = new SessionGrantStore();
    const first = escalation("allow_for_session");
    await resolveWriteBoundary({ boundary: boundary(), absPath: outside, escalation: first.value });
    store.add("thr_a", first.granted);

    const second = escalation("deny");
    const allowed = await resolveWriteBoundary({
      boundary: boundary({ extraRoots: store.list("thr_a") }),
      absPath: join(resolve(cwd, "..", "other"), "c.ts"),
      escalation: second.value,
    });
    expect(allowed).toBeNull();
    expect(second.seen).toEqual([]);
  });
});
