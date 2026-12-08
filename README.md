# bb-plugin-commandcode-api

`bb-plugin-commandcode-api` is an in-process [Command Code](https://commandcode.ai) API provider plugin for [BB](https://github.com/get-bb/bb) with HTTP/1.1 connection pooling, multi-account failover, plan detection, and built-in tools.

## Features

- Streams directly from BB's host bridge over a persistent HTTP/1.1 keep-alive pool (`undici`).
- Accepts multiple API keys in Settings (`Plugins > Command Code API`) or from `COMMANDCODE_API_KEY` / `COMMANDCODE_API_KEYS` / `~/.commandcode/auth.json`. Keys rotate round-robin per step and fail over on `429` rate limits, exhausted quotas, or invalid credentials.
- Checks `/v1/whoami`, `/v1/billing/subscriptions`, and `/v1/billing/credits` per key to show detected tiers along with `5h`, `weekly`, and `monthly` usage limits, and prefers compatible accounts for each model.
- Uses the active chat model for images when set to `Same as text model`, or routes image inputs (including `read_file` on images) to a configured Vision model.
- Runs `read_file`, `write_file`, multi-hunk `edit_file`, `rg`-backed `grep`, `glob`, and `bash` inside the host process, alongside BB `dynamicTools`, `thread/resume`, `thread/fork`, and `plan` mode.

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
| Session fork and branching | `0` (`fork: "none"`) | Supported (`fork: "tip"`, `thread/resume`, `thread/fork`) |
| Turn-level history durability | Replayed from the session log on every spawn | Flushed after each exchange (`sessions/<id>.json`), plus a bounded inline-image/char budget per request |
| Token usage granularity | Context fill only | `4` counters (`input`, `cached`, `output`, `reasoning` tokens) |
| Concurrent accounts and failover | `1` active credential per host | `N` GUI/env keys (`failover` / `round-robin`, auto-cooldowns, `5h`/`wk`/`mo` limits) |
| External binaries required | `2` packages (`cmd` CLI + ACP adapter on `PATH`) | `0` external binaries required |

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
