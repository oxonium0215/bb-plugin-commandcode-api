Command Code API is an in-process provider plugin for BB. It connects to the Command Code HTTP gateway from BB's host bridge over a pooled HTTP/1.1 keep-alive connection (`undici`).

## Capabilities

- Runs `read_file`, `write_file`, multi-hunk `edit_file`, `rg`-backed `grep`, `glob`, and `bash` inside the host process, alongside BB `dynamicTools`, `thread/resume`, `thread/fork`, and `plan` mode.
- Uses the skills BB installs for the host (`skills/configure` catalogue with progressive disclosure) and honours BB's `instructionMode` (`append` / `replace`).
- Exposes the host's MCP servers through two generic tools (`mcp_list`, `mcp_call`) that read `~/.bb/mcp.json` / `<project>/.bb/mcp.json`, start a stdio server on demand and reap it after 120 s idle.
- Accepts multiple API keys in Settings (`Plugins > Command Code API`), `COMMANDCODE_API_KEY`, or `COMMANDCODE_API_KEYS`. A machine that already ran `cmd login` copies its key into that list with `Import`. Keys rotate round-robin per step if configured and fail over on `429` rate limits, exhausted quotas, or invalid credentials.
- Checks `/v1/whoami`, `/v1/billing/subscriptions`, and `/v1/billing/credits` per key for detected plans, `5h` / `weekly` / `monthly` limits, and per-model account choice.
- Routes image inputs and `read_file` image reads through the active chat model (`Same as text model`) or a configured Vision model.
- Supports BB permission modes (`accept-edits`, `auto`, and `full`) and reports `input`, `cached`, `output`, and `reasoning` token counts.
- Answers `bb commandcode-api status` (pool, cooldowns, serving machine) and `reset` (clear cooldowns) from a terminal.

## Accounts and environments

Keys are tried from the top, and the first ready account serves the turn:

1. The account list in `Plugins > Command Code API`, top to bottom — every machine and environment.
2. `COMMANDCODE_API_KEY` / `COMMANDCODE_API_KEYS` in an environment's env — that environment only.

`~/.commandcode/auth.json` (`cmd login`) is not a source of its own: the file belongs to one machine, and `Import` in `This machine` copies its key into that list.

Held by the plugin server, so the same on every machine: the account list, its order, and the selection strategy (contributed to every environment as `COMMANDCODE_ACCOUNTS` and `COMMANDCODE_ACCOUNT_STRATEGY`). A cooldown stays on the machine that recorded it, in `account-state.json`, so a `429` in one thread still cools down in the next.

Per environment: keys in that environment's env (appended after the list) and `COMMANDCODE_ACCOUNT_STRATEGY`. A machine's login, active account, and cooldowns stay on that machine.

The provider status line reports which account would serve the next turn, where its key came from (`settings` or `this environment`), how much of the pool is ready, and the soonest cooldown left.

Settings splits the three questions:

- `Accounts` — the shared list, in the order it is tried: label, key preview, plan badge, and the row's own `↑` `↓` `✎` `✕`, `Test`, `Disable` / `Enable`. Env keys follow, read-only except for `Test`. A disabled key is grayed out, a rejected one reads `invalid key`, and a cooldown stays with the machine that recorded it.
- `This machine` — the machine taking the turn: the account it would serve with, its `cmd login` file with `Import`, the keys cooling down there (each with `Reset`) or rejected there, and `Refresh` to re-read plans and usage. With two or more machines a `Machine` row picks one and names what each can serve (`shared + cmd login`, `cmd login`, `no key`, `offline`).
- `Advanced` — what the server keeps once for every machine: account selection, Vision model, gateway URL, HTTP/1.1 keep-alive, maximum steps per turn.

## Configuration

In Settings under `Plugins > Command Code API` you can add API keys, read detected plans, and import a machine's `cmd login`.

Optional environment variables:

```sh
COMMANDCODE_API_KEY=your_key
COMMANDCODE_API_KEYS=key1,key2
```
