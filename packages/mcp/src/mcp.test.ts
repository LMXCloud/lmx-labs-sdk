import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createServer, TOOL_NAME, type ServerOptions } from "./server.js";

const URL_A = "https://api.seller.dev/v1/quote";

function labs(body: unknown, status = 200) {
  const calls: { url: string; headers: Headers }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function connect(options: ServerOptions) {
  const server = createServer(options);
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

const body = (kind: string, extra: Record<string, unknown> = {}) => ({ schema: "lmx.lookup/1", kind, label: "label", paid_check: null, health: null, ...extra });

test("lists one read-only tool", async () => {
  const client = await connect({ fetch: labs(body("health")).fetchImpl, installId: "mcp-install-0001" });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), [TOOL_NAME]);
  assert.equal(tools[0]?.annotations?.readOnlyHint, true);
  assert.deepEqual(tools[0]?.inputSchema.required, ["url"]);
});

test("asks Labs as platform mcp with the install ID, and explains the answer", async () => {
  const l = labs(body("paid", { paid_check: { verdict: "fail", record_url: "/r/bad" }, health: { status: "down", checked_at: "2026-11-06T10:17:00.000Z", drift: [{ field: "payTo", severity: "high" }], terms: { pay_to: "0xabc" } } }));
  const client = await connect({ fetch: l.fetchImpl, installId: "mcp-install-0001" });
  const result = await client.callTool({ name: TOOL_NAME, arguments: { url: URL_A } });
  assert.equal(l.calls.length, 1);
  assert.equal(l.calls[0]!.url, `https://lmxlabs.app/api/lookup?url=${encodeURIComponent(URL_A)}`);
  assert.equal(l.calls[0]!.headers.get("x-lmx-platform"), "mcp");
  assert.equal(l.calls[0]!.headers.get("x-lmx-install"), "mcp-install-0001");
  const text = (result.content as { type: string; text: string }[])[0]!.text;
  assert.match(text, /Labs: fail/);
  assert.match(text, /FAILED/);
  assert.match(text, /different address than its listing/);
  assert.match(text, /Last health check: down at 2026-11-06T10:17:00.000Z/);
  assert.match(text, /Record: https:\/\/lmxlabs\.app\/r\/bad/);
  assert.deepEqual(result.structuredContent, {
    url: URL_A, status: "fail", level: 1, pay_to_drift: true, live_pay_to: "0xabc", record_url: "https://lmxlabs.app/r/bad", label: "label",
    live: "down", checked_at: "2026-11-06T10:17:00.000Z",
  });
});

test("Labs being down is an answer, not an error", async () => {
  const client = await connect({ fetch: labs({ error: "x" }, 503).fetchImpl, installId: false });
  const result = await client.callTool({ name: TOOL_NAME, arguments: { url: URL_A } });
  assert.notEqual(result.isError, true);
  assert.match((result.content as { text: string }[])[0]!.text, /Labs: unavailable/);
});

test("refuses anything that isn't an https URL, without calling Labs", async () => {
  const l = labs(body("health"));
  const client = await connect({ fetch: l.fetchImpl, installId: false });
  for (const url of ["http://x.dev/a", "not a url", 42]) {
    const result = await client.callTool({ name: TOOL_NAME, arguments: { url } });
    assert.equal(result.isError, true, String(url));
  }
  assert.equal(l.calls.length, 0);
});

test("a query string in the URL is not sent to Labs", async () => {
  const l = labs(body("health"));
  const client = await connect({ fetch: l.fetchImpl, installId: false });
  await client.callTool({ name: TOOL_NAME, arguments: { url: `${URL_A}?wallet=0xabc` } });
  assert.equal(l.calls[0]!.url, `https://lmxlabs.app/api/lookup?url=${encodeURIComponent(URL_A)}`);
});
