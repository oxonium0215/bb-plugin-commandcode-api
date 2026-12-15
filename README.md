# bb-plugin-commandcode-api

`bb-plugin-commandcode-api` is an in-process [Command Code](https://commandcode.ai) API provider plugin for [BB](https://github.com/get-bb/bb) with HTTP/1.1 connection pooling, multi-account failover, plan detection, and built-in tools.

## Features

- Streams directly from BB's host bridge over a persistent HTTP/1.1 keep-alive pool (`undici`).
- Accepts multiple API keys in Settings (`Plugins > Command Code API`) or from `COMMANDCODE_API_KEY` / `COMMANDCODE_API_KEYS`. Keys rotate round-robin per step and fail over on `429` rate limits, exhausted quotas, or invalid credentials. Keys are tried in this order: the settings list (shared by every machine), then the environment's own env keys; see [Accounts and environments](#accounts-and-environments). A machine that already ran `cmd login` has its key copied into that list with `Import`.
- Checks `/v1/whoami`, `/v1/billing/subscriptions`, and `/v1/billing/credits` per key to show detected tiers along with `5h`, `weekly`, and `monthly` usage limits, and prefers compatible accounts for each model.
- Uses the active chat model for images when set to `Same as text model`, or routes image inputs (including `read_file` on images) to a configured Vision model.
- Runs `read_file`, `write_file`, multi-hunk `edit_file`, `rg`-backed `grep`, `glob`, and `bash` inside the host process, alongside BB `dynamicTools`, `thread/resume`, `thread/fork`, and `plan` mode.
- Bash commands, background tasks, and the `bb` calls this provider makes on a thread's behalf run with `BB_THREAD_ID` set to the current thread, so commands written against bb's thread context variables (for example `bb thread show "$BB_THREAD_ID"`) work as documented. Other `BB_*` values bb sets are passed through; this plugin does not invent the ones it cannot know (`BB_PROJECT_ID`, `BB_ENVIRONMENT_ID`, `BB_THREAD_TOKEN`).
- Reaches the host's MCP servers without an ACP harness: `mcp_list` and `mcp_call` read the same `~/.bb/mcp.json` / `<project>/.bb/mcp.json` files MCP Hub writes, start a stdio server on demand (~50 ms for `agy-fast`), and hold it only while the agent keeps using it.
- Uses the skills BB installs for the host: `skills/configure` hands over skill names, descriptions and roots, and the prompt lists them with the file to read, so skill bodies stay on disk until a request matches one.
- Honours BB's `instructionMode`: `append` keeps this provider's base prompt and adds BB's instructions, `replace` lets BB's instructions stand in for the base.
- Keeps long threads usable: once the retained history passes its character budget, the oldest complete turns are replaced by a model-written summary (what was asked, what changed, what is open) instead of being dropped. If that completion fails, the previous mechanical trim still applies, so a turn never depends on it.

## Accounts and environments

Keys are tried from the top, and the first ready account serves the turn:

| Order | Source | Scope |
|---|---|---|
| 1 | The account list in `Plugins > Command Code API`, top to bottom | Every machine and environment |
| 2 | `COMMANDCODE_API_KEY` / `COMMANDCODE_API_KEYS` in an environment's env | That environment only |

`~/.commandcode/auth.json` (`cmd login`) is not a source of its own. That file belongs to one machine, so its key joins the list only when the machine's `Machine state` section imports it, and from then on it is tried like any other list entry.

What the plugin server holds, and so is the same on every machine:

- The account list, its order, and the selection strategy (`Failover` / `Round-robin`). They are contributed to every environment through `COMMANDCODE_ACCOUNTS` and `COMMANDCODE_ACCOUNT_STRATEGY`.

What an environment holds:

- Keys put in that environment's env. They are appended after the account list, so the shared list always wins a tie.
- Env overrides such as `COMMANDCODE_ACCOUNT_STRATEGY` for an environment that should not follow the shared settings.

The provider status line reports which account would serve the next turn, where its key came from (`settings` or `this environment`), how much of the pool is ready, and how long the soonest cooldown still runs.

Settings keeps two things apart, because two different places answer for them:

- `Accounts` — the shared list, in the order it is tried. Each row carries the label, the key preview, the plan badge, and its own controls (`↑` `↓` `✎` `✕`, `Test`, `Disable` / `Enable`). Env keys follow the stored ones and are read-only apart from `Test`. A disabled key is grayed out, a key the gateway rejected reads `invalid key`, and a cooldown never appears here: it belongs to one machine. The fold at the end of the section, `Advanced`, holds what the server keeps once for every machine: account selection, Vision model, gateway URL, HTTP/1.1 keep-alive, and the maximum steps per turn. It starts closed.
- `Machine state` — nothing here is a setting, only what the machine the picker points at reports. With two or more machines the picker at the top names what each can serve (`keys`, `no keys · cmd login`, `no keys`, `offline`), with `Refresh` to re-read plans and usage. Below it: the account `in use`, its `cmd login` file with `Import`, the keys cooling down there — each with `Reset`, plus one `Reset cooldowns` when several are — and any key rejected there.

The account list is stored by the plugin server, so it is the same on every machine; what does not travel is a machine's `~/.commandcode/auth.json`, its active account, and its cooldowns. Those live in `account-state.json` in that machine's plugin data directory, which is why a `429` hit in one thread is still cooling down on the next one, and why the cooldown is shown under `Machine state` rather than in the list. Importing a key is therefore what makes a `cmd login` usable elsewhere — and a key that should be usable from every machine belongs in the list.

## CLI

Two commands answer what the account list would otherwise need the settings screen for:

- `bb commandcode-api status [--host <id-or-name>] [--json]` — the account pool, each account's cooldown, and which machine is in use right now.
- `bb commandcode-api reset [--account <fingerprint|label>] [--host <id-or-name>]` — clear cooldowns without opening settings.

`--host` takes an id or a name; a machine that does not answer is reported as `offline` instead of failing the command, and `--json` prints the payload the settings screen renders.

## Screenshots

### Model selector

![Command Code API model selector](assets/model-selector.png)

### Settings

![Command Code API settings](assets/settings.png)

## Comparison with CLI + ACP subprocess

An ACP wrapper spawns `cmd -p` on every prompt, whereas `bb-plugin-commandcode-api` handles turns inside BB's host bridge over HTTP/1.1:

| Metric | CLI + ACP subprocess | bb-plugin-commandcode-api |
|---|---|---|
| Subprocesses spawned per turn | `1+` process/turn (`cmd -p` cold start + resume) | `0` processes/turn (persistent host bridge) |
| Local CLI startup overhead | `~1.7s` warm / `~15.8s` cold (`3.67 MB` CLI bundle on Windows) | `0 ms` process spawn; reuses warm `HTTP/1.1 keep-alive` pool |
| Base system and built-in tool payload | Full CLI system prompt, hooks, MCP catalogs, and session replay per turn | `~462 chars` system base + `~3.9 KB` tool schemas (`~1.1k` base tokens) |
| Built-in parallel tools | Spawns through CLI wrapper | `6` native in-process tools (`read_file`, `write_file`, multi-hunk `edit_file`, `grep`, `glob`, `bash`) + BB dynamic tools |
| Permission modes | `2` global modes (`--yolo` on vs read-only) | `3` BB modes (`accept-edits`, `auto`, `full`) with workspace enforcement |
| Session fork and branching | `0` (`fork: "none"`) | Supported (`fork: "checkpoint"`, `thread/resume`, `thread/fork`) |
| Turn-level history durability | Replayed from the session log on every spawn | Flushed after each exchange (`sessions/<id>.json`), plus a bounded inline-image/char budget per request |
| Token usage granularity | Context fill only | `4` counters (`input`, `cached`, `output`, `reasoning` tokens) |
| Concurrent accounts and failover | `1` active credential per host | `N` GUI/env keys (`failover` / `round-robin`, auto-cooldowns, `5h`/`wk`/`mo` limits) |
| External binaries required | `2` packages (`cmd` CLI + ACP adapter on `PATH`) | `0` external binaries required |
| MCP access | Whole MCP catalog injected into every turn by the CLI | `2` generic tools; a server starts only when called (`~52 ms`) and is reaped after `120 s` idle |

## Context budget

The gateway stream is stateless, so every step re-sends the whole retained history. Two budgets keep that bounded:

| Budget | Default | Behaviour when exceeded |
|---|---|---|
| Inline images | 2 MB of base64 per conversation | Oldest images are replaced by a placeholder, oldest first |
| Serialized history | 600,000 characters | The oldest complete turns are summarized by one tool-less completion on the same model, and the summary takes their place; the retained tail is trimmed to half the budget first so the next turn does not re-trigger it |

Summaries are written to the session, so a resumed thread starts from the summarized history. The mechanical trim runs afterwards as a safety net (and alone if the summary call fails), and cuts only at user-message boundaries so an assistant tool call never loses its result.

`BB_CCAPI_HISTORY_MAX_CHARS` overrides the 600,000-character budget (values below 1,000 and non-numbers are ignored). It is mainly useful for watching summarization happen: set it to `20000`, run a few turns, and the session store shows the summary message at the head of the history.

### Prompt cache

The provider caches request prefixes, so only the uncached part is billed at the input rate and a cache read costs a fraction of it. Two decisions keep that prefix stable:

- The system prompt carries no working directory. The workspace root is announced in the first user message instead, so switching worktrees does not invalidate the base prompt and the tool schemas behind it. Measured on a fresh worktree: 34,063 uncached input before the change, 271 after.
- Within a turn the message prefix only grows, and summarization rewrites only the oldest turns, so the cache survives across steps.

To see where a run's tokens go, create `~/.bb/plugins/commandcode-api/bridge-data/debug.on`. Each step then appends a line to `debug.jsonl` in the same directory with its key, cache read, uncached input, message count, and fingerprints of the system prompt, tool definitions and message prefix. Delete the file to stop it.

## Permissions and workspace boundary

Outside `full` mode the provider enforces one boundary itself:

- `write_file` and `edit_file` may only touch paths inside the thread's workspace, or inside a root BB adds as an extra writable root (`providerOptions.additionalWorkspaceWriteRoots`).
- `bash` refuses to start in a working directory outside those same roots.
- `permissionMode: "full"` or `permissionScope: "full"` removes the boundary.

When a write or a `bash` working directory falls outside that boundary, the provider follows BB's `permissionEscalation` for the turn:

- `ask` — it raises an approval interaction (`interaction/request`) naming the file change or the command, and waits for the answer. `allow_once` lets that single call through, `allow_for_session` adds the root BB granted to the thread's writable roots for the rest of the thread, and `deny` — or no answer within ten minutes — refuses the call.
- `deny`, or a turn where BB sends no policy — the call is refused immediately, with the same message the tool would have shown.

Commands are not sandboxed. Once `bash` starts, the command runs with the host user's permissions and can write outside the workspace, reach the network, or delete anything that user can. The approval covers the command and its working directory as stated to the user, not what the command goes on to do; there is no filesystem or network isolation layer here.

A command that outlives its grace period is moved to the background instead of holding the turn: `bash` returns with the pid and a log path once `providerOptions.autoBackgroundMs` elapses (default 30 s; `BB_CCAPI_AUTO_BACKGROUND_MS` overrides it, and `0` keeps every command in the foreground). `background: true` starts a command in the background from the start. Both paths land in the same place: the command is registered as a **bb background task**, so the thread shows one item that goes from running to completed (or failed), and the stop button in BB's UI stops it. Under the hood the task runs in a bb terminal session — `bb terminal output <terminalId> --plain` reads it, and `bb terminal stop <terminalId>` ends it — and on a host whose `bb` CLI has no terminals it falls back to a detached process whose output is a log file. The model never chooses a mechanism: the retired `background: "job"` / `"terminal"` / `"detached"` values are still accepted, and mean the same as `true`.

When a background task ends, the next turn starts with a short note naming the task, its exit code, how long it ran, and the tail of its output, so nothing has to poll for it. A task whose host restarted is closed as interrupted instead of staying "running" forever. `BB_CCAPI_BACKGROUND_MODE=terminal|detached` pins the mechanism for debugging. Either way the turn never waits for the child, and Stop no longer blocks on a call that never returns. If a turn dies mid-call anyway, the next turn answers every unanswered tool call with an `error-text` result before the first request is built — the gateway rejects a history that leaves one dangling for good.

Checkpoint forks are implemented: every turn boundary carries a `providerCheckpointId` (`ccapi:<providerThreadId>:<messageCount>`), and `thread/fork` slices the stored history at that point. This is what BB's rewind-and-edit uses — rewinding to an earlier message and editing it forks a new thread that starts from the history exactly as it stood at that turn.

## MCP tools

A thread on this provider gets two tools that proxy the MCP servers the host already configures:

| Tool | Purpose |
|---|---|
| `mcp_list` | Lists configured servers with each tool's input schema. Optional `server` narrows it to one. |
| `mcp_call` | Calls `{ server, tool, arguments }` and returns the MCP result text. |

`mcp_list` prints one block per server: `name v<version> (N tools) — <blurb>`, then one line per tool plus its schema. Detail adapts to the catalogue size so a 200-tool server stays readable:

| Tools on the server | Description | Schema | Entries shown |
|---|---|---|---|
| ≤ 12 | 400 chars | 2,000 chars | all |
| ≤ 40 | 160 chars | 600 chars | all |
| > 40 | 120 chars | omitted | 60, then `(+N more tools)` |

The blurb comes from the hub file (`"description"` or `"title"` on the server entry) and falls back to the MCP `initialize` response (`serverInfo.title` / `instructions`). Most servers send neither, so add a `description` to `~/.bb/mcp.json` when you want one. Tools that advertise `annotations.readOnlyHint` are marked `[read-only]` and reported to BB as read-only results.

### Protocol details the client honours

| Area | Behaviour |
|---|---|
| `initialize` capabilities | Advertises `roots`, so servers resolve workspace paths instead of demanding absolute ones |
| `roots/list` | Answered with the thread's workspace root as a `file://` URI |
| `ping` | Answered |
| `sampling/createMessage`, `elicitation/*` | Answered with method-not-found so a server never waits on a reply this provider cannot produce |
| `notifications/progress` | Resets the request timeout, so a tool that streams progress can outlive the 120 s default |
| `annotations.readOnlyHint` / `destructiveHint` | Surfaced in `mcp_list` and used for the call's read-only flag |

Design points:

- **One source of truth.** Servers come from `~/.bb/mcp.json` and `<project>/.bb/mcp.json`, with `${VAR}` values resolved from `mcp.local.json` first and then the host environment. Nothing is configured here that MCP Hub does not already own.
- **stdio only for now.** Entries with `url` are reported as skipped by `mcp_list` rather than silently ignored.
- **On demand.** A server process starts on first use and is stopped after 120 s idle, so a thread that never touches MCP pays nothing but the two tool schemas.
- **Per-thread off switch.** BB's disallowed-tool list is respected, so a thread that should not reach MCP hides both tools.
- **Failures stay in the turn.** A dead or slow server returns a tool error with its stderr tail instead of breaking the session.

## Skills and instructions

BB owns skill discovery. When a plugin or the skill library installs skills, BB scans the roots and sends this provider `skills/configure` with `{ roots: [{ id, path, skills: [{ name, description }] }] }`. The provider does not re-scan or copy anything:

- Root paths are listed once and skills are deduplicated, so each entry costs one line instead of one line plus a path. On a host with 56 skills the whole section is ~4.5 KB.
- Descriptions shrink through tiers (220/120/90/60/0 chars) before any skill is dropped, so a large catalogue keeps full coverage with shorter blurbs rather than hiding the tail.
- Only a catalogue that cannot fit even as bare names is truncated, and that case still names every remaining skill and says to read `<name>/SKILL.md`, which states its own description and usage.
- The body is read with `read_file` only when a request matches, so an idle skill costs one line of prompt.
- A new `skills/configure` replaces the catalogue; the next turn picks it up.

`instructionMode` decides how BB's thread instructions meet this provider's own base prompt:
| Mode | System prompt |
|---|---|
| `append` (default) | Provider base prompt + workspace + BB instructions + skills |
| `replace` | Workspace + BB instructions + skills (base prompt dropped) |

`replace` with no instructions falls back to `append`, so a thread can never lose the base prompt with nothing to replace it.

## Install in BB

```sh
bb plugin install https://github.com/oxonium0215/bb-plugin-commandcode-api.git
```

From a local checkout:

```sh
bb plugin install .
```

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
```

## License

MIT
