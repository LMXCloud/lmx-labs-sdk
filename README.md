# LMX Labs SDK and MCP server

Ask [LMX Labs](https://lmxlabs.app) about an x402 endpoint before your agent pays it: is it up, does its live 402 match
its listing, who gets paid, and, where Labs has paid for it, whether the answer was right.

| Package | Use it for |
|---|---|
| [`@lmx.labs/sdk`](packages/sdk) | A check and local spend caps inside your own payment code |
| [`@lmx.labs/mcp`](packages/mcp) | One read-only tool, `check_x402_endpoint`, for any MCP host |

Free, no key, no account. If Labs is slow or down, your payment goes ahead unless you choose `strict`.

## Contributing

Issues are welcome here. This repository is a copy: the source lives in Labs' main repository and is exported for each
release, so accepted pull requests are applied there and arrive with the next export.

## License

MIT. LMX Labs is operated by LMX Global Ltd., which also builds LMX Cloud, an x402 inference router. Labs does not
publish ratings of competing routers.
