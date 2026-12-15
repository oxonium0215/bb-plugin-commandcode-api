import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { resolveCommandCodeAccountPool } from "../src/auth.js";
import {
  getSyncedAccounts,
  resetSyncedAccounts,
  setPushedAccountsDir,
  writePushedAccounts,
} from "../src/pool-cache.js";

/** A home with no `cmd login` file, so only the env and the pushed list matter. */
function emptyHome(): string {
  return mkdtempSync(join(tmpdir(), "ccapi-pool-cache-"));
}

const SHARED = { id: "acct_1", label: "work", apiKey: "user_shared_key" };

describe("pushed account list", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = emptyHome();
    resetSyncedAccounts();
    setPushedAccountsDir(dataDir);
  });

  it("stands in for an env that names no account", () => {
    const home = emptyHome();
    writePushedAccounts(dataDir, [SHARED]);

    const pool = resolveCommandCodeAccountPool({
      envVars: {},
      homeDir: home,
      fallbackAccounts: getSyncedAccounts(),
    });

    expect(
      pool.accounts.map((account) => [account.id, account.label, account.apiKey, account.source]),
    ).toEqual([["acct_1", "work", "user_shared_key", "gui"]]);
  });

  it("never overrides a key the env names", () => {
    const home = emptyHome();
    writePushedAccounts(dataDir, [SHARED]);

    const pool = resolveCommandCodeAccountPool({
      envVars: { COMMANDCODE_API_KEY: "user_from_env" },
      homeDir: home,
      fallbackAccounts: getSyncedAccounts(),
    });

    expect(pool.accounts.map((account) => account.apiKey)).toEqual(["user_from_env"]);
  });

  it("is not consulted while nothing has been pushed", () => {
    const home = emptyHome();
    const pool = resolveCommandCodeAccountPool({
      envVars: {},
      homeDir: home,
      fallbackAccounts: getSyncedAccounts(),
    });
    expect(pool.accounts).toEqual([]);
  });

  it("drops blank keys and trims the rest", () => {
    writePushedAccounts(dataDir, [
      { id: "acct_1", label: "work", apiKey: "  user_shared_key  " },
      { id: "acct_2", label: "empty", apiKey: "   " },
    ]);
    expect(getSyncedAccounts()).toEqual([
      { id: "acct_1", label: "work", apiKey: "user_shared_key" },
    ]);
  });

  it("keeps the newest push", () => {
    writePushedAccounts(dataDir, [SHARED]);
    writePushedAccounts(dataDir, [{ id: "acct_2", label: "later", apiKey: "user_later_key" }]);
    expect(getSyncedAccounts().map((account) => account.label)).toEqual(["later"]);
  });

  it("reads nothing before a bridge has said where to look", () => {
    resetSyncedAccounts();
    writePushedAccounts(dataDir, [SHARED]);
    expect(getSyncedAccounts()).toEqual([]);
  });
});
