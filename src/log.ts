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
  if (typeof error === "object" && error !== null) {
    // Bridge failures arrive as plain JSON-RPC error objects, and "[object
    // Object]" is worse than useless in a log line or a tool result.
    const payload = error as { message?: unknown; code?: unknown; data?: unknown };
    const parts: string[] = [];
    if (typeof payload.message === "string") parts.push(payload.message);
    if (payload.code !== undefined) parts.push(`code=${String(payload.code)}`);
    if (payload.data !== undefined) {
      try {
        parts.push(JSON.stringify(payload.data));
      } catch {
        // Unserialisable data: the message and code still identify the failure.
      }
    }
    if (parts.length > 0) return parts.join(" ");
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}
