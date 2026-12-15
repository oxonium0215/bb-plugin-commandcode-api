/** bb's documented thread context names, for tests and docs. */
export const THREAD_CONTEXT_KEYS: readonly string[] = [
  "BB_PROJECT_ID",
  "BB_THREAD_ID",
  "BB_ENVIRONMENT_ID",
  "BB_THREAD_TOKEN",
  "BB_THREAD_STORAGE",
];

/**
 * Env for a child that acts as this thread's shell: bash commands, background
 * wrappers, and the `bb` CLI calls this plugin makes on the thread's behalf.
 * The thread id is the one value this process knows; everything else bb may
 * have set is passed through untouched.
 */
export function threadChildEnv(
  threadId: string | null | undefined,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // A copy: the host process serves several threads and must not be rewritten.
  const env: NodeJS.ProcessEnv = { ...base };
  const id = threadId?.trim() ?? "";
  if (id.length === 0) return env;
  env.BB_THREAD_ID = id;
  return env;
}
