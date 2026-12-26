# LMX Labs SDK and MCP server

**Check an x402 endpoint before your agent pays it.** Is it up? Does its live 402 match its listing on price, network
and payee? And where [LMX Labs](https://lmxlabs.app) has paid for it, was the answer right?

Free, no key, no account. If Labs is slow or down, your payment goes ahead unless you choose `strict`.

| Package | Use it for |
|---|---|
| [`@lmx.labs/sdk`](packages/sdk) | A check and local spend caps inside your own payment code |
| [`@lmx.labs/mcp`](packages/mcp) | One read-only tool, `check_x402_endpoint`, for any MCP host |

## In your payment code

```bash
npm install @lmx.labs/sdk
```

```ts
import { wrapFetchWithPayment } from "@x402/fetch"; // or the x402 fetch wrapper you already use
import { withLabs } from "@lmx.labs/sdk";

const pay = wrapFetchWithPayment(withLabs(fetch), client);
const response = await pay("https://api.seller.com/v1/endpoint");
```

By default it warns and doesn't block. The [SDK README](packages/sdk) covers blocking, spend caps and what leaves your
machine.

## In an MCP host

```json
{
  "mcpServers": {
    "lmx-labs": { "command": "npx", "args": ["-y", "@lmx.labs/mcp"] }
  }
}
```

Claude Code: `claude mcp add lmx-labs -- npx -y @lmx.labs/mcp`

## Without installing anything

```bash
curl -G https://lmxlabs.app/api/lookup --data-urlencode "url=https://api.seller.com/v1/endpoint"
```

## What to expect

Most answers today come from Labs' unpaid health check, which covers uptime and whether the live 402 matches the
listing. Paid correctness checks cover far fewer endpoints. `private` means a paid check exists but its result isn't
public.

- [How checks work](https://lmxlabs.app/docs/how-it-works)
- [Public ledger](https://lmxlabs.app/ledger)
- [Look up an endpoint](https://lmxlabs.app/lookup)

## Contributing

Issues are welcome here. This repository is a copy: the source lives in Labs' main repository and is exported for each
release, so accepted pull requests are applied there and arrive with the next export.

## License

MIT. LMX Labs is operated by LMX Global Ltd., which also builds LMX Cloud, an x402 inference router. Labs does not
publish ratings of competing routers.
