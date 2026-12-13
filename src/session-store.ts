import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GatewayMessage } from "./gateway.js";
import { describeError, logWarn } from "./log.js";

export interface StoredThreadState {
  providerThreadId: string;
  cwd: string;
  model?: string;
  reasoningLevel?: string;
  messages: GatewayMessage[];
  totalUsage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
    totalTokens: number;
  };
}

function safeFileId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

/** Sessions untouched for this long are orphans, not history worth keeping. */
const DEFAULT_PRUNE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * A stored thread is only restorable if it actually holds a conversation. A
 * freshly started thread writes an empty record so `turn/start` can find its
 * cwd, but advertising that as restorable would be a lie.
 */
export function isStoredThreadRestorable(
  state: StoredThreadState | null,
): state is StoredThreadState {
  return state !== null && Array.isArray(state.messages) && state.messages.length > 0;
}

export class ThreadSessionStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "sessions");
    mkdirSync(this.dir, { recursive: true });
  }

  /**
   * Off unless `<dataDir>/debug.on` exists: a diagnostic, not state. When on it
   * appends one line per step so cache behaviour can be compared between runs.
   */
  appendDebug(event: Record<string, unknown>): void {
    try {
      const root = join(this.dir, "..");
      if (!existsSync(join(root, "debug.on"))) return;
      appendFileSync(join(root, "debug.jsonl"), `${JSON.stringify({ ts: Date.now(), ...event })}\n`, "utf8");
    } catch {
      // Diagnostics never break a turn.
    }
  }

  private pathFor(providerThreadId: string): string {
    return join(this.dir, `${safeFileId(providerThreadId)}.json`);
  }

  load(providerThreadId: string): StoredThreadState | null {
    try {
      const raw = readFileSync(this.pathFor(providerThreadId), "utf8");
      const parsed = JSON.parse(raw) as StoredThreadState;
      if (!parsed || !Array.isArray(parsed.messages)) return null;
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        logWarn(`ignoring unreadable thread session ${providerThreadId}: ${describeError(error)}`);
      }
      return null;
    }
  }

  /**
   * Write through a uniquely named temp file and rename into place, so two
   * saves of the same thread never share a temp path and a reader never sees a
   * half-written record.
   */
  save(state: StoredThreadState): void {
    mkdirSync(this.dir, { recursive: true });
    const target = this.pathFor(state.providerThreadId);
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, target);
    } catch (error) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Best-effort temp cleanup; the original failure is what matters.
      }
      throw error;
    }
  }

  /**
   * Drop session files nothing has touched in months. Archived threads are
   * removed outright elsewhere, so what is left here are orphans from crashes
   * and environment churn; they would otherwise accumulate forever.
   *
   * The mtime is floored before comparing because it carries sub-millisecond
   * precision, so a file written during this very call could otherwise age a
   * negative amount and survive a zero age limit.
   */
  pruneSessions(options: { maxAgeMs?: number; now?: number } = {}): number {
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_PRUNE_MAX_AGE_MS;
    const now = options.now ?? Date.now();
    let entries: string[];
    try {
      entries = readdirSync(this.dir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const file = join(this.dir, entry);
      try {
        const stat = statSync(file);
        if (!stat.isFile()) continue;
        // A file written this millisecond can report an mtime marginally ahead of
        // the clock, which would read as a negative age and never age out.
        const ageMs = Math.max(0, now - Math.floor(stat.mtimeMs));
        if (ageMs < maxAgeMs) continue;
        rmSync(file, { force: true });
        removed += 1;
      } catch {
        // Unreadable or already gone: nothing to prune.
      }
    }
    return removed;
  }

  /**
   * Drop a thread's history. Discarded and archived threads must stay gone:
   * without this the next resume would resurrect them from disk.
   */
  remove(providerThreadId: string): void {
    try {
      rmSync(this.pathFor(providerThreadId), { force: true });
    } catch (error) {
      logWarn(`failed to remove thread session ${providerThreadId}: ${describeError(error)}`);
    }
  }
}
