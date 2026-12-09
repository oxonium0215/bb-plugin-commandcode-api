/**
 * The only place these capabilities are written by hand. They are shared by two
 * call sites: `host.ts` advertises them in the bridge `initialize` result, and
 * `server.ts` passes them to `bb.providers.register({ capabilities })`.
 *
 * BB derives `supportsSessionRewind` from the server registration alone
 * (`capabilities.fork === "checkpoint"`), while the bridge advertises the same
 * capability at initialize. If the two disagree, BB keeps offering rewind and
 * then refuses every message edit, so neither value may be written by hand at
 * a call site.
 */
export const PROVIDER_FORK_CAPABILITY = "checkpoint" as const;

/**
 * Permission modes this provider implements. Read by the same two call sites as
 * `PROVIDER_FORK_CAPABILITY` (see above): the bridge `initialize` result in
 * `host.ts` and the provider registration in `server.ts`. Never inline the list.
 */
export const PROVIDER_PERMISSION_MODES = ["accept-edits", "auto", "full"] as const;
