import assert from "node:assert/strict";
import test from "node:test";

import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";

import { addLabs, emptyState, type LabsEvent, type LabsOptions } from "./index.js";

/* These run against the real @x402/core client and @x402/fetch, with a stub scheme that "signs" instead of a wallet. */

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const URL_A = "https://api.seller.dev/v1/quote";

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64");

/** A seller speaking x402 v2. `onPaid` answers the paid retry. */
function seller(over: { resource?: unknown; onPaid?: () => Response } = {}) {
  const calls = { unpaid: 0, paid: 0 };
  const document = {
    x402Version: 2,
    resource: "resource" in over ? over.resource : { url: URL_A },
    accepts: [{ scheme: "exact", network: "eip155:8453", asset: USDC_BASE, amount: "10000", payTo: PAY_TO, maxTimeoutSeconds: 60, extra: {} }],
  };
  const refuse = () => new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": encode(document) } });
  const settle = () => new Response('{"ok":true}', {
    status: 200, headers: { "PAYMENT-RESPONSE": encode({ success: true, transaction: "0x1", network: "eip155:8453" }) },
  });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (!request.headers.has("payment-signature")) {
      calls.unpaid += 1;
      return refuse();
    }
    calls.paid += 1;
    return (over.onPaid ?? settle)();
  }) as typeof fetch;
  return { fetchImpl, calls, refuse };
}

function labs(over: Record<string, unknown> = {}) {
  const urls: string[] = [];
  const lookupFetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ schema: "lmx.lookup/1", kind: "health", label: "x", paid_check: null, health: { status: "up", terms: { pay_to: PAY_TO } }, ...over }));
  }) as typeof fetch;
  return { lookupFetch, urls };
}

function agent(options: LabsOptions, sign?: () => Promise<never>) {
  const signed: unknown[] = [];
  const events: LabsEvent[] = [];
  const warnings: string[] = [];
  const client = new x402Client().register("eip155:8453", {
    scheme: "exact",
    // Lets the client's own $1 default cap value the stub's asset.
    findDefaultAsset: () => ({ asset: USDC_BASE, decimals: 6, symbol: "USDC" }),
    createPaymentPayload: async (x402Version: number, requirement: unknown) => {
      if (sign) await sign();
      signed.push(requirement);
      return { x402Version, payload: { signature: "0xstub" } };
    },
  });
  const returned = addLabs(client, { installId: false, onWarning: (message) => warnings.push(message), onCheck: (event) => events.push(event), ...options });
  assert.equal(returned, client, "returns the same client");
  return { client, signed, events, warnings };
}

test("checks with Labs before signing, then the payment goes through and counts as spend", async () => {
  const s = seller();
  const l = labs();
  const state = emptyState();
  const a = agent({ lookupFetch: l.lookupFetch, state, caps: { dailyUsd: 1 } });
  const response = await wrapFetchWithPayment(s.fetchImpl, a.client)(URL_A);
  assert.equal(response.status, 200);
  assert.deepEqual(l.urls, [`https://lmxlabs.app/api/lookup?url=${encodeURIComponent(URL_A)}`]);
  assert.equal(a.signed.length, 1);
  assert.equal(a.events[0]?.decision, "pay");
  assert.equal(a.events[0]?.check?.live, "up");
  assert.equal(state.total, 0.01);
  assert.deepEqual(state.held, []);
});

test("block mode aborts on a confirmed failed check, with nothing signed or held", async () => {
  const s = seller();
  const state = emptyState();
  const a = agent({ lookupFetch: labs({ kind: "paid", paid_check: { verdict: "fail", record_url: "/r/bad" } }).lookupFetch, precheck: "block", state });
  await assert.rejects(wrapFetchWithPayment(s.fetchImpl, a.client)(URL_A), /Payment creation aborted: Not paying: LMX Labs has a failed paid check/);
  assert.equal(a.signed.length, 0);
  assert.equal(s.calls.paid, 0);
  assert.equal(a.events[0]?.reason, "precheck");
  assert.deepEqual(state.held, []);
});

test("Labs being down never stops a payment", async () => {
  const s = seller();
  const down = (async () => { throw new Error("network down"); }) as typeof fetch;
  const a = agent({ lookupFetch: down, precheck: "block" });
  assert.equal((await wrapFetchWithPayment(s.fetchImpl, a.client)(URL_A)).status, 200);
  assert.equal(a.events[0]?.check?.status, "unavailable");
});

test("a cap refuses before Labs is asked", async () => {
  const s = seller();
  const l = labs();
  const a = agent({ lookupFetch: l.lookupFetch, caps: { perCallUsd: 0.005 } });
  await assert.rejects(wrapFetchWithPayment(s.fetchImpl, a.client)(URL_A), /over the per-call cap/);
  assert.equal(l.urls.length, 0);
  assert.equal(a.signed.length, 0);
});

test("parallel calls can't pass a daily cap together", async () => {
  const s = seller();
  const a = agent({ lookupFetch: labs().lookupFetch, caps: { dailyUsd: 0.015 } });
  const pay = wrapFetchWithPayment(s.fetchImpl, a.client);
  const results = await Promise.allSettled([pay(URL_A), pay(URL_A)]);
  assert.deepEqual(results.map((item) => item.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(s.calls.paid, 1);
});

test("a signing failure frees the held price", async () => {
  const state = emptyState();
  const a = agent({ lookupFetch: labs().lookupFetch, state, caps: { dailyUsd: 1 } }, async () => { throw new Error("wallet locked"); });
  await assert.rejects(wrapFetchWithPayment(seller().fetchImpl, a.client)(URL_A), /wallet locked/);
  assert.deepEqual(state.held, []);
  assert.equal(state.total, 0);
});

test("a refused payment is not spend, and pauses that URL", async () => {
  const state = emptyState();
  const s: ReturnType<typeof seller> = seller({ onPaid: () => s.refuse() });
  const a = agent({ lookupFetch: labs().lookupFetch, state, caps: { dailyUsd: 1 } });
  const pay = wrapFetchWithPayment(s.fetchImpl, a.client);
  assert.equal((await pay(URL_A)).status, 402);
  assert.equal(state.total, 0);
  assert.deepEqual(state.held, []);
  await assert.rejects(pay(URL_A), /its last paid retry came back 402/);
  assert.equal(s.calls.paid, 1);
});

test("a different pay-to address than Labs saw warns by default, and strict refuses it", async () => {
  const elsewhere = { health: { status: "up", terms: { pay_to: OTHER } } };
  const loose = agent({ lookupFetch: labs(elsewhere).lookupFetch });
  assert.equal((await wrapFetchWithPayment(seller().fetchImpl, loose.client)(URL_A)).status, 200);
  assert.match(loose.warnings.join("\n"), /asks to be paid at 0x1111.* last saw 0x2222/);

  const strict = agent({ lookupFetch: labs(elsewhere).lookupFetch, precheck: "strict" });
  await assert.rejects(wrapFetchWithPayment(seller().fetchImpl, strict.client)(URL_A), /last saw 0x2222/);
  assert.equal(strict.signed.length, 0);
});

test("a 402 that names no URL is not looked up; caps still apply, and strict refuses it", async () => {
  const l = labs();
  const state = emptyState();
  const a = agent({ lookupFetch: l.lookupFetch, state, caps: { dailyUsd: 1 } });
  assert.equal((await wrapFetchWithPayment(seller({ resource: undefined }).fetchImpl, a.client)(URL_A)).status, 200);
  assert.equal(l.urls.length, 0);
  assert.equal(state.total, 0.01);

  const strict = agent({ lookupFetch: l.lookupFetch, precheck: "strict" });
  await assert.rejects(wrapFetchWithPayment(seller({ resource: undefined }).fetchImpl, strict.client)(URL_A), /names no URL/);
});
