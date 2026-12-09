import { dirname, resolve, sep } from "node:path";

export type ApprovalDecision = "allow_once" | "allow_for_session" | "deny";

/**
 * What BB's `runtimePermissionPolicy` asks of this provider. `ask` means the
 * turn may raise an approval interaction; `deny` means anything outside
 * `permissionScope` is refused outright without prompting.
 */
export type EscalationPolicy = "ask" | "deny";

export interface EscalationContext {
  permissionMode?: string;
  permissionScope?: string;
  /** `runtimePermissionPolicy.permissionEscalation`; absent outside `auto`. */
  permissionEscalation?: string | null;
}

export function resolveEscalationPolicy(ctx: EscalationContext): EscalationPolicy {
  // `full`/`full` lifts the workspace boundary entirely (see
  // checkWriteBoundary), so no escalation can be reached in that turn.
  if (ctx.permissionMode === "full" || ctx.permissionScope === "full") return "deny";
  return ctx.permissionEscalation === "ask" ? "ask" : "deny";
}

export interface ApprovalAnswer {
  decision: ApprovalDecision;
  /** Roots BB granted for the rest of the thread on `allow_for_session`. */
  writeRoots: readonly string[];
  /** Why a refusal happened when the round trip itself broke. */
  failure?: string;
}

/** What a tool sees: the decision, plus the bridge error when there was one. */
export type ApprovalOutcome = Omit<ApprovalAnswer, "writeRoots">;

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * Reads the `interaction/request` result. BB answers with a discriminated
 * resolution (`{decision} | {kind: "user_answer"} | …`), and anything this
 * provider does not understand has to fail closed: an unknown or missing
 * answer must never be read as consent.
 */
export function readApprovalResolution(result: unknown): ApprovalAnswer {
  if (typeof result !== "object" || result === null) return { decision: "deny", writeRoots: [] };
  const raw = result as {
    decision?: unknown;
    grantedPermissions?: { fileSystem?: { write?: unknown } };
  };
  const decision =
    raw.decision === "allow_once" || raw.decision === "allow_for_session" ? raw.decision : "deny";
  const writeRoots = readStringArray(raw.grantedPermissions?.fileSystem?.write);
  return { decision, writeRoots };
}

/**
 * Roots a session grant should cover. BB usually names them itself; when it
 * does not, the granted path's directory is the narrowest useful scope — the
 * file itself is not, because the agent will write siblings next.
 */
export function grantRootsForAnswer(answer: ApprovalAnswer, target: string): string[] {
  if (answer.decision !== "allow_for_session") return [];
  if (answer.writeRoots.length > 0) return answer.writeRoots.map((root) => resolve(root));
  return [dirname(resolve(target))];
}

/**
 * Session-scoped grants, keyed by thread. Kept here rather than in the tool
 * context so a grant survives the per-call context rebuild.
 */
export class SessionGrantStore {
  private readonly roots = new Map<string, Set<string>>();

  add(threadId: string, roots: readonly string[]): void {
    if (roots.length === 0) return;
    const existing = this.roots.get(threadId) ?? new Set<string>();
    for (const root of roots) existing.add(root);
    this.roots.set(threadId, existing);
  }

  list(threadId: string): string[] {
    return [...(this.roots.get(threadId) ?? [])];
  }

  clear(threadId: string): void {
    this.roots.delete(threadId);
  }

  /** True when `absPath` sits under a granted root. */
  covers(threadId: string, absPath: string): boolean {
    const target = resolve(absPath);
    for (const root of this.list(threadId)) {
      const normalized = root.endsWith(sep) ? root : `${root}${sep}`;
      if (target === root || target.startsWith(normalized)) return true;
    }
    return false;
  }
}
