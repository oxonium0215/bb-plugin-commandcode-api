# bb-plugin-commandcode-api

In-process [Command Code](https://commandcode.ai) API provider plugin for [BB](https://github.com/get-bb/bb) with HTTP/1.1 connection pooling, multi-account failover, plan-aware routing, and native tools.

## Features

- **In-process streaming bridge**: runs directly inside BB's host bridge over a persistent HTTP/1.1 keep-alive pool (`undici`) without spawning a CLI subprocess per prompt.
- **Multi-account failover & rotation**: add multiple API keys in **Settings → Plugins → Command Code API** (or via `COMMANDCODE_API_KEY` / `COMMANDCODE_API_KEYS` / `~/.commandcode/auth.json`) with automatic switching on `429` rate limits, exhausted quotas, or invalid credentials, plus per-step round-robin rotation.
- **Live plan & usage detection**: inspects `/v1/whoami`, `/v1/billing/subscriptions`, and `/v1/billing/credits` per key to display detected tiers along with `5h`, `weekly`, and `monthly` usage limits, and automatically prefers compatible accounts per model.
- **Configurable Vision model**: uses the active chat model natively when multimodal (`Same as text model`), or routes images via an optional fallback/override Vision model (including `read_file` on images).
- **Fast built-in tools & BB integration**: `read_file`, `write_file`, `edit_file` (multi-hunk atomic edits), `grep` (`rg` accelerated), `glob`, `bash`, and `dynamicTools` forwarding, with `thread/resume`, `thread/fork`, and `plan` mode.

## Architectural & Numerical Comparison

Comparison between a traditional **CLI + ACP Subprocess** wrapper (invoking `cmd -p` on every prompt) and **bb-plugin-commandcode-api** (persistent in-process HTTP/1.1 streaming):

| Metric | CLI + ACP Subprocess | **bb-plugin-commandcode-api** |
|---|---|---|
| **Subprocesses spawned per turn** | `1+` process/turn (`cmd -p` cold start + resume) | `0` processes/turn (persistent host bridge) |
| **Local CLI startup overhead** | `~1.7s` warm / `~15.8s` cold (`3.67 MB` CLI bundle on Windows) | `0 ms` process spawn; reuses warm `HTTP/1.1 keep-alive` pool |
| **Base system + built-in tool payload** | Full CLI system prompt, hooks, MCP catalogs & session replay per turn | `~462 chars` system base + `~3.9 KB` tool schemas (`~1.1k` base tokens) |
| **Built-in parallel tools** | Spawns through CLI wrapper | `6` native in-process tools (`read_file`, `write_file`, multi-hunk `edit_file`, `grep`, `glob`, `bash`) + BB dynamic tools |
| **Permission modes** | `2` global modes (`--yolo` on vs read-only) | `3` BB modes (`accept-edits`, `auto`, `full`) with workspace enforcement |
| **Session fork & branching** | `0` (`fork: "none"`) | Supported (`fork: "tip"`, `thread/resume`, `thread/fork`) |
| **Token usage granularity** | Context fill only | `4` counters (`input`, `cached`, `output`, `reasoning` tokens) |
| **Concurrent accounts & failover** | `1` active credential per host | `N` GUI/env keys (`failover` / `round-robin`, auto-cooldowns, `5h`/`wk`/`mo` limits) |
| **External binaries required** | `2` packages (`cmd` CLI + ACP adapter on `PATH`) | `0` external binaries required |

## Install in BB

```sh
bb plugin install https://github.com/oxonium0215/bb-plugin-commandcode-api.git
```

Or locally from a checkout:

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
