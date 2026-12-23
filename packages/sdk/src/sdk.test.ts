import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { readChallenge } from "./challenge.js";
import { emptyState, LabsBlockedError, withLabs, type LabsEvent, type LabsOptions } from "./index.js";
import { interpret } from "./lookup.js";

type FetchInput = string | URL | Request;

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const URL_A = "https://api.seller.dev/v1/quote";

function requirement(amount: string, payTo = PAY_TO, asset = USDC_BASE) {
  return { scheme: "exact", network: "eip155:8453", asset, amount, payTo, maxTimeoutSeconds: 60 };
}

function challengeV2(amount = "10000", payTo = PAY_TO, asset = USDC_BASE): Response {
  const doc = { x402Version: 2, resource: { url: URL_A }, accepts: [requirement(amount, payTo, asset)] };
  return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") } });
}

/** A seller: unpaid calls get a 402, paid calls (with a payment header) get 200. */
function seller(amount = "10000", payTo = PAY_TO, asset = USDC_BASE) {
  const calls: { paid: boolean }[] = [];
  const base = (async (_input: FetchInput, init?: RequestInit) => {
    const paid = new Headers(init?.headers).has("payment-signature");
    calls.push({ paid });
    return paid ? new Response('{"ok":true}', { status: 200, headers: { "PAYMENT-RESPONSE": "e30=" } }) : challengeV2(amount, payTo, asset);
  }) as typeof fetch;
  return { base, calls };
}

/** What a payment wrapper does: call, and on a 402 retry with a payment header. */
async function payThrough(wrapped: typeof fetch, url = URL_A): Promise<Response> {
  const first = await wrapped(url);
  if (first.status !== 402) return first;
  return wrapped(url, { headers: { "PAYMENT-SIGNATURE": "signed" } });
}

function lookupBody(kind: string, extra: Record<string, unknown> = {}) {
  return { schema: "lmx.lookup/1", query: URL_A, url: URL_A, host: "api.seller.dev", kind, level: 0, label: "x", checked_at: null, paid_check: null, health: null, endpoints: [], ...extra };
}

function labs(body: unknown, opts: { status?: number; delayMs?: number; throws?: boolean } = {}) {
  const calls: { url: string; headers: Headers }[] = [];
  const lookupFetch = (async (input: FetchInput, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    if (opts.throws) throw new Error("network down");
    if (opts.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, opts.delayMs);
        init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); });
      });
    }
    return new Response(JSON.stringify(body), { status: opts.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { lookupFetch, calls };
}

function options(extra: Partial<LabsOptions> = {}): LabsOptions & { warnings: string[]; events: LabsEvent[] } {
  const warnings: string[] = [];
  const events: LabsEvent[] = [];
  return { installId: "test-install-0001", onWarning: (message) => warnings.push(message), onCheck: (event) => events.push(event), warnings, events, ...extra };
}

test("reads v2 challenges from the header and v1 challenges from the body, and values USDC", async () => {
  const v2 = await readChallenge(challengeV2("25000"));
  assert.equal(v2?.x402Version, 2);
  assert.equal(v2?.resource, URL_A);
  assert.equal(v2?.options[0]?.usd, 0.025);
  assert.equal(v2?.options[0]?.payTo, PAY_TO);

  const v1 = await readChallenge(new Response(JSON.stringify({
    x402Version: 1, accepts: [{ scheme: "exact", network: "base", maxAmountRequired: "5000", asset: USDC_BASE, payTo: PAY_TO, resource: URL_A }],
  }), { status: 402 }));
  assert.equal(v1?.options[0]?.usd, 0.005);
  assert.equal(v1?.resource, URL_A);

  const other = await readChallenge(challengeV2("5000", PAY_TO, "0x9999999999999999999999999999999999999999"));
  assert.equal(other?.options[0]?.usd, null, "unknown assets are not valued");
  assert.equal(await readChallenge(new Response("nope", { status: 402 })), null);
  assert.equal(await readChallenge(new Response("{}", { status: 200 })), null);
});

test("by default it checks with Labs, warns nothing on a pass, and the payment goes through", async () => {
  const s = seller();
  const l = labs(lookupBody("paid", { level: 1, paid_check: { verdict: "pass", record_url: "/r/abc" } }));
  const o = options({ lookupFetch: l.lookupFetch });
  const response = await payThrough(withLabs(s.base, o));
  assert.equal(response.status, 200);
  assert.deepEqual(s.calls.map((call) => call.paid), [false, true]);
  assert.equal(l.calls.length, 1);
  assert.equal(l.calls[0]!.url, `https://lmxlabs.app/api/lookup?url=${encodeURIComponent(URL_A)}`);
  assert.equal(l.calls[0]!.headers.get("x-lmx-platform"), "sdk");
  assert.equal(l.calls[0]!.headers.get("x-lmx-install"), "test-install-0001");
  assert.equal(o.events[0]?.check?.status, "pass");
  assert.equal(o.events[0]?.check?.recordUrl, "https://lmxlabs.app/r/abc");
  assert.deepEqual(o.warnings, []);
});

test("a slow, failing or broken Labs never blocks a payment, even in block mode", async () => {
  for (const [name, l] of [
    ["slow", labs(lookupBody("health"), { delayMs: 2_000 })],
    ["500", labs({ error: "x" }, { status: 500 })],
    ["network error", labs(null, { throws: true })],
    ["garbage", labs({ hello: "world" })],
  ] as const) {
    const s = seller();
    const o = options({ lookupFetch: l.lookupFetch, precheck: "block", timeoutMs: 50 });
    const started = Date.now();
    const response = await payThrough(withLabs(s.base, o));
    assert.equal(response.status, 200, name);
    assert.ok(Date.now() - started < 1_000, `${name} gave up quickly`);
    assert.equal(o.events[0]?.check?.status, "unavailable", name);
    assert.equal(o.events[0]?.decision, "pay", name);
  }
});

test("with precheck off it never calls Labs", async () => {
  const s = seller();
  const l = labs(lookupBody("paid", { paid_check: { verdict: "fail" } }));
  const response = await payThrough(withLabs(s.base, options({ lookupFetch: l.lookupFetch, precheck: "off" })));
  assert.equal(response.status, 200);
  assert.equal(l.calls.length, 0);
});

test("block refuses a confirmed failed check before anything is signed", async () => {
  const s = seller();
  const l = labs(lookupBody("paid", { level: 1, paid_check: { verdict: "fail", record_url: "/r/bad" } }));
  const o = options({ lookupFetch: l.lookupFetch, precheck: "block" });
  await assert.rejects(payThrough(withLabs(s.base, o)), (error: unknown) => {
    assert.ok(error instanceof LabsBlockedError);
    assert.equal(error.reason, "precheck");
    assert.match(error.message, /failed paid check/);
    return true;
  });
  assert.deepEqual(s.calls.map((call) => call.paid), [false], "no paid retry happened");
  assert.equal(o.events[0]?.decision, "blocked");
});

test("block refuses listing drift on who gets paid; warn reports it and pays", async () => {
  const drift = lookupBody("health", { health: { drift: [{ field: "payTo", listed: PAY_TO, live: OTHER, severity: "high" }], terms: { pay_to: OTHER } } });
  await assert.rejects(payThrough(withLabs(seller().base, options({ lookupFetch: labs(drift).lookupFetch, precheck: "block" }))), LabsBlockedError);

  const o = options({ lookupFetch: labs(drift).lookupFetch });
  assert.equal((await payThrough(withLabs(seller().base, o))).status, 200);
  assert.ok(o.warnings.some((message) => /different address than its listing/.test(message)));
  assert.ok(o.warnings.some((message) => message.includes(`last saw ${OTHER}`)), "a 402 asking a different address than Labs saw is reported");
});

test("private, health-only and queued answers never block", async () => {
  for (const body of [lookupBody("paid_private", { level: 1, paid_check: { verdict: "private" } }), lookupBody("health"), lookupBody("queued", { level: null })]) {
    const o = options({ lookupFetch: labs(body).lookupFetch, precheck: "block" });
    assert.equal((await payThrough(withLabs(seller().base, o))).status, 200, String(body.kind));
    assert.deepEqual(o.warnings, []);
  }
});

test("answers are cached, so a second call to the same endpoint makes no second lookup", async () => {
  const l = labs(lookupBody("health"));
  const wrapped = withLabs(seller().base, options({ lookupFetch: l.lookupFetch }));
  await payThrough(wrapped);
  await payThrough(wrapped);
  assert.equal(l.calls.length, 1);
});

test("caps: per call, per seller per day, and per day, counted from paid retries", async () => {
  const off = { precheck: "off" as const };
  await assert.rejects(payThrough(withLabs(seller("200000").base, options({ ...off, caps: { perCallUsd: 0.1 } }))),
    (error: unknown) => error instanceof LabsBlockedError && error.reason === "cap" && /per-call cap/.test(error.message));

  const state = emptyState();
  const wrapped = withLabs(seller("10000").base, options({ ...off, state, caps: { perSellerDailyUsd: 0.025 } }));
  await payThrough(wrapped);
  await payThrough(wrapped);
  assert.equal(state.bySeller[PAY_TO.toLowerCase()], 0.02);
  await assert.rejects(payThrough(wrapped), /per-seller cap/);

  let clock = Date.parse("2026-11-06T23:59:00Z");
  const daily = withLabs(seller("10000").base, options({ ...off, caps: { dailyUsd: 0.015 }, now: () => clock }));
  await payThrough(daily);
  await assert.rejects(payThrough(daily), /today's cap/);
  clock = Date.parse("2026-11-07T00:01:00Z");
  assert.equal((await payThrough(daily)).status, 200, "the daily cap resets at UTC midnight");
});

test("a 402 that is never paid does not count toward caps", async () => {
  const state = emptyState();
  const wrapped = withLabs(seller("10000").base, options({ precheck: "off", state, caps: { dailyUsd: 1 } }));
  await wrapped(URL_A);
  assert.equal(state.total, 0);
});

test("allow and deny lists", async () => {
  await assert.rejects(payThrough(withLabs(seller().base, options({ precheck: "off", caps: { denyHosts: ["seller.dev"] } }))), /deny list/);
  await assert.rejects(payThrough(withLabs(seller().base, options({ precheck: "off", caps: { allowHosts: ["other.dev"] } }))), /allow list/);
  assert.equal((await payThrough(withLabs(seller().base, options({ precheck: "off", caps: { allowHosts: ["*.seller.dev"] } })))).status, 200);
});

test("an unknown asset with caps set warns by default and blocks when asked", async () => {
  const odd = "0x9999999999999999999999999999999999999999";
  const o = options({ precheck: "off", caps: { perCallUsd: 1 } });
  assert.equal((await payThrough(withLabs(seller("5", PAY_TO, odd).base, o))).status, 200);
  assert.ok(o.warnings.some((message) => /caps cannot be checked/.test(message)));
  await assert.rejects(payThrough(withLabs(seller("5", PAY_TO, odd).base, options({ precheck: "off", caps: { perCallUsd: 1 }, unknownPrice: "block" }))), LabsBlockedError);
});

test("a price change warns by default and blocks when asked", async () => {
  const state = emptyState();
  const o = options({ precheck: "off", state });
  await payThrough(withLabs(seller("10000").base, o));
  await payThrough(withLabs(seller("30000").base, o));
  assert.ok(o.warnings.some((message) => /now asks \$0\.03; it asked \$0\.01/.test(message)));

  const blocking = options({ precheck: "off", state: emptyState(), priceChange: "block" });
  await payThrough(withLabs(seller("10000").base, blocking));
  await assert.rejects(payThrough(withLabs(seller("30000").base, blocking)), (error: unknown) => error instanceof LabsBlockedError && error.reason === "price_change");
});

test("responses that are not 402 challenges pass straight through", async () => {
  const l = labs(lookupBody("health"));
  const ok = (async () => new Response("hi", { status: 200 })) as typeof fetch;
  const notChallenge = (async () => new Response("pay me", { status: 402 })) as typeof fetch;
  assert.equal(await (await withLabs(ok, options({ lookupFetch: l.lookupFetch }))(URL_A)).text(), "hi");
  assert.equal((await withLabs(notChallenge, options({ lookupFetch: l.lookupFetch }))(URL_A)).status, 402);
  assert.equal(l.calls.length, 0);
});

test("installId false sends none; the default is created once and reused", async () => {
  const l = labs(lookupBody("health"));
  await payThrough(withLabs(seller().base, options({ lookupFetch: l.lookupFetch, installId: false })));
  assert.equal(l.calls[0]!.headers.has("x-lmx-install"), false);

  const home = await mkdtemp(path.join(tmpdir(), "lmx-sdk-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    const first = labs(lookupBody("health"));
    const second = labs(lookupBody("health"));
    await payThrough(withLabs(seller().base, { lookupFetch: first.lookupFetch, onWarning: () => undefined }));
    await payThrough(withLabs(seller().base, { lookupFetch: second.lookupFetch, onWarning: () => undefined }));
    const id = first.calls[0]!.headers.get("x-lmx-install");
    assert.match(id ?? "", /^[A-Za-z0-9-]{8,64}$/);
    assert.equal(second.calls[0]!.headers.get("x-lmx-install"), id, "the same install keeps its ID");
    assert.equal((await readFile(path.join(home, ".lmx-labs", "install-id"), "utf8")).trim(), id);
  } finally {
    process.env.HOME = previous;
  }
});

test("lookup answers map to statuses", () => {
  assert.equal(interpret(lookupBody("paid", { paid_check: { verdict: "pass" } }), 1, "b").status, "pass");
  assert.equal(interpret(lookupBody("paid", { paid_check: { verdict: "fail" } }), 1, "b").status, "fail");
  assert.equal(interpret(lookupBody("paid", { paid_check: { verdict: "inconclusive" } }), 1, "b").status, "private");
  assert.equal(interpret(lookupBody("first_look"), 1, "b").status, "health");
  assert.equal(interpret(lookupBody("rate_limited"), 1, "b").status, "unavailable");
  assert.equal(interpret({ kind: "paid" }, 1, "b").status, "unavailable", "a response without the schema is not trusted");
});

test("works when the payment wrapper passes Request objects, as @x402/fetch does", async () => {
  const calls: boolean[] = [];
  const base = (async (input: FetchInput) => {
    const paid = input instanceof Request && input.headers.has("PAYMENT-SIGNATURE");
    calls.push(paid);
    return paid ? new Response("{}", { status: 200 }) : challengeV2("10000");
  }) as typeof fetch;
  const state = emptyState();
  const wrapped = withLabs(base, options({ precheck: "off", state, caps: { dailyUsd: 1 } }));
  const first = await wrapped(new Request(URL_A));
  assert.equal(first.status, 402);
  const retry = new Request(URL_A);
  retry.headers.set("PAYMENT-SIGNATURE", "signed");
  assert.equal((await wrapped(retry)).status, 200);
  assert.deepEqual(calls, [false, true]);
  assert.equal(state.total, 0.01, "the paid retry is recognised from the Request's own headers");
});

const upHealth = (status: string) => ({ status, checked_at: "2026-11-06T10:17:00.000Z", drift: [], terms: { pay_to: PAY_TO } });

test("health status comes through, and an endpoint Labs saw down warns without blocking", async () => {
  const check = interpret(lookupBody("health", { health: upHealth("down") }), 1, "b");
  assert.equal(check.live, "down");
  assert.equal(check.checkedAt, "2026-11-06T10:17:00.000Z");

  const o = options({ lookupFetch: labs(lookupBody("health", { health: upHealth("broken_402") })).lookupFetch, precheck: "block" });
  assert.equal((await payThrough(withLabs(seller().base, o))).status, 200);
  assert.ok(o.warnings.some((message) => /last saw .* broken 402/.test(message)));
});

test("strict pays after a pass or a health check that saw it up, and refuses everything else before signing", async () => {
  const pays = [
    lookupBody("paid", { level: 1, paid_check: { verdict: "pass" } }),
    lookupBody("health", { health: upHealth("up") }),
    lookupBody("paid_private", { level: 1, paid_check: { verdict: "private" }, health: upHealth("up") }),
  ];
  for (const body of pays) {
    const o = options({ lookupFetch: labs(body).lookupFetch, precheck: "strict" });
    assert.equal((await payThrough(withLabs(seller().base, o))).status, 200, String(body.kind));
  }
  const refuses: [string, ReturnType<typeof labs>][] = [
    ["queued", labs(lookupBody("queued", { level: null }))],
    ["unavailable", labs({ error: "x" }, { status: 503 })],
    ["down", labs(lookupBody("health", { health: upHealth("down") }))],
    ["private without health", labs(lookupBody("paid_private", { level: 1, paid_check: { verdict: "private" } }))],
    ["fail", labs(lookupBody("paid", { level: 1, paid_check: { verdict: "fail" }, health: upHealth("up") }))],
  ];
  for (const [name, l] of refuses) {
    const s = seller();
    await assert.rejects(payThrough(withLabs(s.base, options({ lookupFetch: l.lookupFetch, precheck: "strict" }))),
      (error: unknown) => error instanceof LabsBlockedError && error.reason === "precheck", name);
    assert.deepEqual(s.calls.map((call) => call.paid), [false], `${name}: nothing was paid`);
  }
});

test("parallel calls can't pass a cap together: the price is held before the lookup", async () => {
  const state = emptyState();
  const l = labs(lookupBody("health"), { delayMs: 20 });
  const wrapped = withLabs(seller("10000").base, options({ lookupFetch: l.lookupFetch, state, caps: { dailyUsd: 0.015 } }));
  const results = await Promise.allSettled([payThrough(wrapped), payThrough(wrapped)]);
  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(state.total, 0.01);
  assert.deepEqual(state.held, [], "the settled hold became spend");
});

test("a blocked or unsettled payment releases its hold", async () => {
  const state = emptyState();
  const failLookup = labs(lookupBody("paid", { level: 1, paid_check: { verdict: "fail" } }));
  await assert.rejects(payThrough(withLabs(seller().base, options({ lookupFetch: failLookup.lookupFetch, precheck: "block", state, caps: { dailyUsd: 1 } }))));
  assert.deepEqual(state.held, []);

  const refusing = (async () => challengeV2("10000")) as typeof fetch;
  await payThrough(withLabs(refusing, options({ precheck: "off", state, caps: { dailyUsd: 1 } })));
  assert.deepEqual(state.held, []);
  assert.equal(state.total, 0);
});

test("a hold that never comes back expires", async () => {
  let clock = 1_000_000;
  const state = emptyState();
  const wrapped = withLabs(seller("10000").base, options({ precheck: "off", state, caps: { dailyUsd: 0.015 }, now: () => clock }));
  await wrapped(URL_A);
  await assert.rejects(wrapped(URL_A), /spent or held \$0\.01/);
  clock += 121_000;
  assert.equal((await wrapped(URL_A)).status, 402, "approved again once the hold expired");
});

test("after a paid retry comes back 402, the same URL isn't paid again for a while", async () => {
  let clock = 1_000_000;
  const refusing = (async () => challengeV2("10000")) as typeof fetch;
  const wrapped = withLabs(refusing, options({ precheck: "off", now: () => clock }));
  assert.equal((await payThrough(wrapped)).status, 402);
  await assert.rejects(payThrough(wrapped), (error: unknown) => error instanceof LabsBlockedError && error.reason === "repeat_402");
  clock += 601_000;
  assert.equal((await payThrough(wrapped)).status, 402, "allowed again after the pause");

  const off = withLabs(refusing, options({ precheck: "off", repeatPauseMs: 0 }));
  await payThrough(off);
  assert.equal((await payThrough(off)).status, 402, "repeatPauseMs 0 turns it off");
});

test("a state saved before holds existed still works", async () => {
  const old = { day: "", total: 0, bySeller: {}, lastPrice: {} };
  const wrapped = withLabs(seller("10000").base, options({ precheck: "off", state: old, caps: { dailyUsd: 1 } }));
  assert.equal((await payThrough(wrapped)).status, 200);
  assert.equal(old.total, 0.01);
});

test("Labs is sent the endpoint only: no query string, fragment or login, and one lookup covers every query", async () => {
  const s = seller();
  const l = labs(lookupBody("health"));
  const wrapped = withLabs(s.base, options({ lookupFetch: l.lookupFetch }));
  const login = URL_A.replace("https://", "https://me:pw@");
  await payThrough(wrapped, `${login}?wallet=0xabc&key=secret#top`);
  await payThrough(wrapped, `${URL_A}?wallet=0xdef`);
  assert.deepEqual(l.calls.map((call) => call.url), [`https://lmxlabs.app/api/lookup?url=${encodeURIComponent(URL_A)}`]);
});
