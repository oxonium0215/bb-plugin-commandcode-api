Command Code API is an in-process provider plugin for BB. It connects to the Command Code HTTP gateway from BB's host bridge over a pooled HTTP/1.1 keep-alive connection (`undici`).

## Capabilities

- Runs `read_file`, `write_file`, multi-hunk `edit_file`, `rg`-backed `grep`, `glob`, and `bash` inside the host process, alongside BB `dynamicTools`, `thread/resume`, `thread/fork`, and `plan` mode.
- Uses the skills BB installs for the host (`skills/configure` catalogue with progressive disclosure) and honours BB's `instructionMode` (`append` / `replace`).
- Exposes the host's MCP servers through two generic tools (`mcp_list`, `mcp_call`) that read `~/.bb/mcp.json` / `<project>/.bb/mcp.json`, start a stdio server on demand and reap it after 120 s idle.
- Accepts multiple API keys in Settings (`Plugins > Command Code API`), `COMMANDCODE_API_KEY`, `COMMANDCODE_API_KEYS`, or `~/.commandcode/auth.json`. Keys rotate round-robin per step if configured and fail over on `429` rate limits, exhausted quotas, or invalid credentials.
- Checks `/v1/whoami`, `/v1/billing/subscriptions`, and `/v1/billing/credits` per key to show detected plans and `5h`, `weekly`, and `monthly` usage limits, and picks compatible accounts for each model.
- Routes image inputs and `read_file` image reads through the active chat model (`Same as text model`) or a configured Vision model.
- Supports BB permission modes (`accept-edits`, `auto`, and `full`) and reports `input`, `cached`, `output`, and `reasoning` token counts.

## Accounts and environments

Keys are tried from the top, and the first ready account serves the turn:

1. The account list in `Plugins > Command Code API`, top to bottom — every environment on this host.
2. `COMMANDCODE_API_KEY` / `COMMANDCODE_API_KEYS` in an environment's env — that environment only.
3. `~/.commandcode/auth.json` (`cmd login`), when the toggle below is on — every environment on this host.

Host wide: the account list, its order, the selection strategy, the `cmd login` toggle (contributed to every environment as `COMMANDCODE_ACCOUNTS`, `COMMANDCODE_ACCOUNT_STRATEGY`, `COMMANDCODE_INCLUDE_LOCAL_AUTH`), and the cooldowns in `account-state.json`, so a key that hit a `429` in one thread is still cooling down in the next one.

Per environment: keys put in that environment's env (appended after the account list) and env overrides such as `COMMANDCODE_ACCOUNT_STRATEGY` or `COMMANDCODE_INCLUDE_LOCAL_AUTH`. A different host has its own login, its own account list, and its own `account-state.json`.

The provider status line reports which account would serve the next turn, where its key came from (`settings`, `this environment`, or `cmd login`), how much of the pool is ready, and how long the soonest cooldown still runs. Each row of the account list carries the plan badge, `Active`, and any issue with its reason and remaining time.

Settings keeps the two scopes apart. `Accounts` is the shared list, marked `shared by every host`; with more than one machine connected, `status: <machine>` names where the cooldown state came from and `Active` reads `Active on <machine>`. `This machine — <machine>` shows that machine's `cmd login`, `Active here` when that login serves turns, the `Use this machine's login` toggle, and a `Machines` line marking each host `✓ shared`, `✓ cmd login`, `✕ no key`, or `offline`.

`cmd login` is per machine: a key that should serve every machine belongs in the shared list.

## Configuration

In Settings under `Plugins > Command Code API`, you can add API keys, test connections, check detected plans and usage limits, and set a Vision model.

Optional environment variables:

```sh
COMMANDCODE_API_KEY=your_key
COMMANDCODE_API_KEYS=key1,key2
```

The `This machine` block holds the `cmd login` toggle and the `Machines` line. The Advanced section controls account selection (`Failover (top ready account)` or `Round-robin (rotate)`), a custom gateway URL, HTTP/1.1 keep-alive enforcement, and maximum steps per turn.
