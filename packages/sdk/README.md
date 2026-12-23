# @lmx.labs/sdk

Check an x402 endpoint against [LMX Labs](https://lmxlabs.app) before your agent pays it, and keep local spend caps.
One wrap, no keys, no account. If Labs is slow or down, your payment goes ahead.

```ts
import { wrapFetchWithPayment } from "@x402/fetch"; // or the x402 fetch wrapper you already use
import { withLabs } from "@lmx.labs/sdk";

// Wrap the fetch your payment wrapper calls, so Labs sees each 402 before it is paid.
const pay = wrapFetchWithPayment(withLabs(fetch), client);

const response = await pay("https://api.seller.com/v1/endpoint");
```

That's it. By default the SDK:

- looks the endpoint up with LMX Labs before payment (one GET, 1 second timeout, cached for an hour),
- warns, without blocking, if Labs has a public failed paid check on file or saw the endpoint ask to be paid at a
  different address than its listing,
- warns if Labs' last health check saw the endpoint down, gone, or with a broken 402 paywall,
- warns if the price changed since the last call to the same endpoint,
- pays as normal in every other case, including when Labs doesn't answer.

For most endpoints today, Labs' answer comes from its unpaid health check: is it up, and does the live 402 match the
listing on price, network and who gets paid. Where Labs has paid for the endpoint itself, you also get whether the
answer was right, with a record you can verify when the result is public.

### No fetch to wrap? Hook the x402 client

If you hand an x402 client to something else that does the fetching, such as an MCP client or a framework, attach the
same check to the client's own payment hooks:

```ts
import { addLabs } from "@lmx.labs/sdk";

addLabs(client); // your x402Client from @x402/core; takes the same options as withLabs
```

It runs before the client signs. A refused payment makes the client throw `Payment creation aborted: …` with the
reason, and `onCheck` gets the details. Use `withLabs` or `addLabs`, not both.

Prefer `withLabs` when you control the fetch. The client only tells its hooks the URL that the seller's 402 names, so
with `addLabs` a dishonest seller could name someone else's endpoint. That affects the lookup and the host allow and
deny lists, not the price caps. The SDK warns when the pay-to address isn't the one Labs last saw for that URL, and
`precheck: "strict"` refuses it.

## What Labs answers

| `check.status` | Means |
|---|---|
| `pass` | A public paid correctness check passed. `check.recordUrl` links the record. |
| `fail` | A public paid check failed, confirmed with a citation and a second paid call. |
| `private` | A paid check exists, but the seller hasn't agreed to be named, so the verdict isn't public. |
| `health` | No paid check. Labs' unpaid check of the 402 paywall is all there is. |
| `queued` | Labs hadn't seen this endpoint. It's queued, and the next lookup will have an answer. |
| `unavailable` | Labs didn't answer in time or couldn't be reached. Treated as no signal. |

Each check also carries `live`, what Labs' last unpaid health check saw (`up`, `down`, `gone`, `not_x402`,
`broken_402`, …), and `checkedAt`, when that check ran. Health checks run three times a day.

## Options

```ts
withLabs(fetch, {
  precheck: "warn",          // "off" | "warn" | "block" | "strict"
  caps: {
    perCallUsd: 0.10,        // most one call may cost
    perSellerDailyUsd: 2,    // most one seller (pay-to address) may get per UTC day
    dailyUsd: 10,            // most all calls may cost per UTC day
    allowHosts: ["*.trusted.dev"],
    denyHosts: ["bad.example"],
  },
  priceChange: "warn",       // "off" | "warn" | "block"
  unknownPrice: "allow",     // with caps set, a price in an asset the SDK can't value: "allow" (warns) or "block"
  repeatPauseMs: 600_000,    // after a paid retry comes back 402, don't pay that URL again for this long (0: off)
  network: "eip155:8453",    // prefer this network when a 402 offers several
  platform: "sdk",           // platforms embedding the SDK: set your own name
  onCheck: (event) => {},    // every 402 the SDK evaluated, and what it decided
  onWarning: (message) => {},// default: console.warn("[lmx-labs] …")
});
```

- **`block`** refuses to pay only when Labs has a confirmed failed check, or saw the endpoint ask to be paid at a
  different address than its listing. Private, health-only and queued answers never block.
- **`strict`** fails closed. It pays only after a passed check, or a health check that saw the paywall up. It
  refuses everything else, including queued answers, Labs not answering, and endpoints Labs last saw down. Use it
  when your agent should only pay endpoints Labs has seen.
- A refused call throws `LabsBlockedError` (`reason`: `"precheck"`, `"cap"`, `"price_change"` or `"repeat_402"`)
  before anything is signed. Catch it to decide what your agent does next.
- Caps hold a call's price as soon as its 402 is approved, before anything is signed, so parallel calls can't pass a
  cap together. The hold becomes spend when the payment settles, and is dropped if it doesn't (or after two minutes).
  Totals are per UTC day, in memory. Pass `state` (from `emptyState()`) to share it between wrappers or restore it
  after a restart. Prices are valued only for known USDC contracts.

## With the x402 client's own limits

Use `@x402/fetch` 2.23.0 or later. Since then the x402 clients cap each payment at $1 and accept only known USD
stablecoins by default. Those limits stay on when you add Labs. The SDK's caps apply first, before the 402 reaches
the client. Keep both: the client's limits guard the signer, and Labs' caps add per-seller and daily totals, host
lists and price-change checks.

## What leaves your machine

With `precheck` on, one request per endpoint per hour:

```
GET https://lmxlabs.app/api/lookup?url=<the endpoint URL, without its query string>
x-lmx-platform: sdk
x-lmx-install: <random install ID>
```

The install ID is random, created once and kept in `~/.lmx-labs/install-id`. It lets Labs count installs, and
carries nothing about you, your wallet or your requests. Pass `installId: false` to send none.

The URL goes without its query string, fragment or login, so a wallet, search or key in it stays on your machine.
The SDK never signs, never holds funds, and never sends query strings, request bodies, response bodies, headers, wallet addresses
or transaction hashes anywhere. With `precheck: "off"` it makes no network calls of its own.

Labs uses the lookups to see which endpoints agents are about to pay, and puts the most-asked untested ones into its
weekly paid checks, so answers improve as more agents use it.

## License

MIT. LMX Labs is operated by LMX Global Ltd., which also builds LMX Cloud, an x402 inference router. Labs does not
publish ratings of competing routers.
