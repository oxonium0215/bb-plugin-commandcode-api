import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ThreadSessionStore, type StoredThreadState } from "../src/session-store.js";

const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

function emptyState(providerThreadId: string): StoredThreadState {
  return {
    providerThreadId,
    cwd: "/work/repo",
    messages: [],
    totalUsage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    },
  };
}

describe("ThreadSessionStore.pruneSessions", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ccapi-store-"));
  const sessionsDir = join(dataDir, "sessions");
  const store = new ThreadSessionStore(dataDir);

  afterAll(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("removes an aged-out session and keeps fresh and non-session files", () => {
    const stale = new Date(Date.now() - 2 * MAX_AGE_MS);

    const old = join(sessionsDir, "ccapi_old.json");
    writeFileSync(old, JSON.stringify(emptyState("ccapi_old")));
    utimesSync(old, stale, stale);

    // Old, but not a session record: a half-written save someone left behind.
    const leftover = join(sessionsDir, "ccapi_old.json.123.tmp");
    writeFileSync(leftover, "{}");
    utimesSync(leftover, stale, stale);

    store.save(emptyState("ccapi_fresh"));

    expect(store.pruneSessions()).toBe(1);

    const remaining = readdirSync(sessionsDir);
    expect(remaining).not.toContain("ccapi_old.json");
    expect(remaining).toContain("ccapi_old.json.123.tmp");
    expect(remaining).toContain("ccapi_fresh.json");
  });

  it("removes nothing when every session is young enough", () => {
    expect(store.pruneSessions()).toBe(0);
  });

  it("honours an explicit age limit", () => {
    store.save(emptyState("ccapi_second"));
    expect(store.pruneSessions({ maxAgeMs: 0 })).toBe(2);
    expect(readdirSync(sessionsDir)).not.toContain("ccapi_fresh.json");
  });
});
