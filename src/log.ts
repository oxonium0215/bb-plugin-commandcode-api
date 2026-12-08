const PREFIX = "[commandcode-api]";

/**
 * Diagnostics go to stderr: the provider bridge owns stdout for JSON-RPC.
 * Persistence failures must never be silent, but they must also never break a
 * turn, so this never throws.
 */
export function logWarn(message: string): void {
  try {
    process.stderr.write(`${PREFIX} ${message}\n`);
  } catch {
    // Stderr unavailable (closed pipe); nothing left to report to.
  }
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
