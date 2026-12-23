# @lmx.labs/mcp

An MCP server with one tool, `check_x402_endpoint`. Before an agent pays an x402 endpoint, it can ask
[LMX Labs](https://lmxlabs.app) what's known about it:

- whether a paid correctness check **passed** or **failed** (with a link to the record),
- whether the endpoint's live 402 matches its listing, including **who gets paid**,
- or that Labs hasn't tested it yet.

Free, no key, no account. The tool never pays or signs anything.

## Add it

Claude Desktop, Cursor, or any MCP host that runs stdio servers:

```json
{
  "mcpServers": {
    "lmx-labs": {
      "command": "npx",
      "args": ["-y", "@lmx.labs/mcp"]
    }
  }
}
```

Claude Code: `claude mcp add lmx-labs -- npx -y @lmx.labs/mcp`

## The tool

`check_x402_endpoint({ url })` returns a short explanation the agent can act on, plus the same facts as
structured content:

| Field | Meaning |
|---|---|
| `status` | `pass`, `fail`, `private` (a paid check exists but the seller isn't named), `health` (only the unpaid paywall check), `queued` (not seen yet), or `unavailable` |
| `level` | 1 = paid correctness check on file, 0 = unpaid health check only |
| `pay_to_drift` | Labs saw the endpoint ask to be paid at a different address than its listing |
| `live_pay_to` | The address Labs last saw in its 402. Compare it with the one you're about to pay. |
| `live`, `checked_at` | What Labs' last unpaid health check saw (`up`, `down`, `gone`, `not_x402`, `broken_402`, …) and when. |
| `record_url` | The public record, when there is one |

## What leaves your machine

One request per endpoint per hour:

```
GET https://lmxlabs.app/api/lookup?url=<the endpoint URL, without its query string>
x-lmx-platform: mcp
x-lmx-install: <random install ID>
```

The install ID is random, created once in `~/.lmx-labs/install-id`, and only lets Labs count installs. Set
`LMX_LABS_INSTALL_ID=off` to send none. The URL goes without its query string, fragment or login. Nothing else
about you, your agent or your requests is sent.

To use the same check inside your own payment code, see [`@lmx.labs/sdk`](https://www.npmjs.com/package/@lmx.labs/sdk).

## License

MIT. LMX Labs is operated by LMX Global Ltd., which also builds LMX Cloud, an x402 inference router. Labs does not
publish ratings of competing routers.
