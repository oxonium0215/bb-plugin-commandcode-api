Command Code API is an in-process provider plugin for BB. It connects to the Command Code HTTP gateway from BB's host bridge over a pooled HTTP/1.1 keep-alive connection (`undici`).

## Capabilities

- Runs `read_file`, `write_file`, multi-hunk `edit_file`, `rg`-backed `grep`, `glob`, and `bash` inside the host process, alongside BB `dynamicTools`, `thread/resume`, `thread/fork`, and `plan` mode.
- Uses the skills BB installs for the host (`skills/configure` catalogue with progressive disclosure) and honours BB's `instructionMode` (`append` / `replace`).
- Exposes the host's MCP servers through two generic tools (`mcp_list`, `mcp_call`) that read `~/.bb/mcp.json` / `<project>/.bb/mcp.json`, start a stdio server on demand and reap it after 120 s idle.
- Accepts multiple API keys in Settings (`Plugins > Command Code API`), `COMMANDCODE_API_KEY`, `COMMANDCODE_API_KEYS`, or `~/.commandcode/auth.json`. Keys rotate round-robin per step if configured and fail over on `429` rate limits, exhausted quotas, or invalid credentials.
- Checks `/v1/whoami`, `/v1/billing/subscriptions`, and `/v1/billing/credits` per key to show detected plans and `5h`, `weekly`, and `monthly` usage limits, and picks compatible accounts for each model.
- Routes image inputs and `read_file` image reads through the active chat model (`Same as text model`) or a configured Vision model.
- Supports BB permission modes (`accept-edits`, `auto`, and `full`) and reports `input`, `cached`, `output`, and `reasoning` token counts.

## Configuration

In Settings under `Plugins > Command Code API`, you can add API keys, test connections, check detected plans and usage limits, and set a Vision model.

Optional environment variables:

```sh
COMMANDCODE_API_KEY=your_key
COMMANDCODE_API_KEYS=key1,key2
```

The Advanced section controls switching mode (`Failover` or `Round-robin`), importing `~/.commandcode/auth.json`, a custom gateway URL, HTTP/1.1 keep-alive enforcement, and maximum steps per turn.
