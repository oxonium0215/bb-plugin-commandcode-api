export interface PreviousLiveSession {
  providerThreadId: string;
}

/**
 * The provider session BB orphaned by starting this thread over again.
 *
 * When BB sends `thread/start` for a thread that is still live, it has reset the
 * context (`/clear`), and the previous provider thread can never be resumed from
 * that thread again. Its file would otherwise sit on disk until the age-based
 * prune. A different thread's session is never touched here.
 */
export function orphanedSessionOnRestart(
  previous: PreviousLiveSession | undefined,
  nextProviderThreadId: string,
): string | null {
  if (previous === undefined) return null;
  if (previous.providerThreadId === nextProviderThreadId) return null;
  return previous.providerThreadId;
}
