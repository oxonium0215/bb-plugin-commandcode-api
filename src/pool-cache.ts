import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveSharedFile } from "./account-state.js";

/**
 * The shared account list, as the server last pushed it to this machine.
 *
 * BB hands a provider process its contributed env once, when the process
 * starts. A machine that was already running when a key was added or imported
 * would therefore keep resolving an empty pool until the next restart: every
 * turn failing with "No Command Code accounts" while the list on screen shows a
 * ready key.
 *
 * The server pushes the list over host RPC after each change, and the push is
 * written to the plugin root both roles already share (the same place cooldowns
 * live), because the host entry and the provider bridge are separate processes.
 * Pool resolution falls back to it only when the env names no account at all.
 */
export interface SyncedAccount {
  id: string;
  label: string;
  apiKey: string;
}

const FILE_NAME = "pushed-accounts.json";

/** The file both roles resolve from their own data dir. */
export function pushedAccountsFile(dataDir: string): string {
  return resolveSharedFile(dataDir, FILE_NAME);
}

let cachedDir: string | null = null;

/** Where this process reads the pushed list from. Set at bridge start. */
export function setPushedAccountsDir(dataDir: string): void {
  cachedDir = dataDir;
}

/** Store the list the server pushed. Atomic, so a reader never sees half a file. */
export function writePushedAccounts(dataDir: string, accounts: readonly SyncedAccount[]): void {
  const clean = accounts
    .map((account) => ({
      id: account.id,
      label: account.label,
      apiKey: account.apiKey.trim(),
    }))
    .filter((account) => account.apiKey.length > 0);
  const target = pushedAccountsFile(dataDir);
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ accounts: clean, pushedAt: Date.now() })}\n`, "utf8");
  renameSync(temp, target);
}

/**
 * The pushed list, or nothing when this machine has never been pushed to. A
 * missing or unreadable file is "no push", never an error: the env may still
 * name the accounts.
 */
export function getSyncedAccounts(): readonly SyncedAccount[] {
  if (cachedDir === null) return [];
  try {
    const raw = JSON.parse(readFileSync(pushedAccountsFile(cachedDir), "utf8")) as unknown;
    const list = (raw as { accounts?: unknown }).accounts;
    if (!Array.isArray(list)) return [];
    return list.flatMap((item) => {
      const entry = item as Partial<SyncedAccount> | null;
      const apiKey = typeof entry?.apiKey === "string" ? entry.apiKey.trim() : "";
      if (!apiKey) return [];
      return [
        {
          id: typeof entry?.id === "string" && entry.id.length > 0 ? entry.id : `pushed_${apiKey}`,
          label: typeof entry?.label === "string" && entry.label.length > 0 ? entry.label : "Account",
          apiKey,
        },
      ];
    });
  } catch {
    return [];
  }
}

/** Where the list would be read from, for a message that has to say so. */
export function describePushedAccountsFile(): string {
  return cachedDir === null ? "(not set)" : pushedAccountsFile(cachedDir);
}

/** Forget the pushed list. Tests only. */
export function resetSyncedAccounts(): void {
  cachedDir = null;
}
