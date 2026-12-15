/**
 * The shared account list, as the server last pushed it to this machine.
 *
 * BB hands a provider process its contributed env once, when the process
 * starts. A machine that was already running when a key was added or imported
 * would therefore keep resolving an empty pool until the next restart — every
 * turn failing with "No Command Code accounts" while the list on screen shows a
 * ready key. The server pushes the list here after each change, and pool
 * resolution falls back to it when the env says nothing.
 *
 * Module scope, not the env: the push has to land in the process that serves
 * turns, and env cannot be changed in a process that is already up.
 */
export interface SyncedAccount {
  id: string;
  label: string;
  apiKey: string;
}

let synced: readonly SyncedAccount[] = [];

/** Replace the pushed list. Blank keys are dropped, never stored. */
export function setSyncedAccounts(accounts: readonly SyncedAccount[]): void {
  synced = accounts
    .map((account) => ({
      id: account.id,
      label: account.label,
      apiKey: account.apiKey.trim(),
    }))
    .filter((account) => account.apiKey.length > 0);
}

/** The pushed list, oldest push replaced by the newest. */
export function getSyncedAccounts(): readonly SyncedAccount[] {
  return synced;
}

/** Forget the pushed list. Tests and process shutdown only. */
export function resetSyncedAccounts(): void {
  synced = [];
}
