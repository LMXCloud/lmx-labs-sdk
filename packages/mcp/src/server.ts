import { LookupClient, persistedInstallId, type LabsCheck } from "@lmx.labs/sdk";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/*
 * One tool, check_x402_endpoint: what LMX Labs knows about an x402 endpoint, for an agent deciding whether to pay
 * it. It calls the free lookup API as platform "mcp" with a random install ID, and never pays, signs or sends
 * anything about the agent's own requests.
 */

export const TOOL_NAME = "check_x402_endpoint";

export interface ServerOptions {
  /** Labs API base URL. Default https://lmxlabs.app. */
  endpoint?: string;
  /** Install ID, or false for none. Default: ~/.lmx-labs/install-id. */
  installId?: string | false;
  /** Lookup timeout in ms. Default 10 seconds: the agent asked, so there is time to wait. */
  timeoutMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
  now?: () => number;
}

/** Sent to MCP hosts. A test keeps it equal to package.json. */
export const VERSION = "0.1.0";

const ADVICE: Record<LabsCheck["status"], string> = {
  pass: "A paid correctness check passed. Labs has evidence this endpoint returns correct answers.",
  fail: "A paid correctness check FAILED: Labs confirmed a wrong answer with a citation and a second paid call. Don't pay unless you have a reason to trust it anyway.",
  private: "Labs has a paid correctness check on file, but its result is private. It is neither a pass nor a fail. Treat it as no verdict.",
  health: "No paid correctness check. Labs only checks that the 402 paywall answers and matches its listing.",
  queued: "Labs hadn't seen this endpoint. It is queued for a health check; ask again later.",
  unavailable: "Labs could not be reached or did not answer. No signal either way.",
};

/** The text an agent reads, plus the same facts as JSON. Exported for tests. */
export function describe(url: string, check: LabsCheck): { text: string; data: Record<string, unknown> } {
  const lines = [`${url}`, `Labs: ${check.status}${check.label ? ` (${check.label})` : ""}`, ADVICE[check.status]];
  if (check.payToDrift) lines.push("Warning: Labs saw this endpoint ask to be paid at a different address than its listing.");
  if (check.livePayTo) lines.push(`Labs last saw it ask to be paid at ${check.livePayTo}. Compare with the address in the 402 you are about to pay.`);
  if (check.live) lines.push(`Last health check: ${check.live.replace("_", " ")}${check.checkedAt ? ` at ${check.checkedAt}` : ""}.`);
  if (check.recordUrl) lines.push(`Record: ${check.recordUrl}`);
  if (check.error) lines.push(`(${check.error})`);
  return {
    text: lines.join("\n"),
    data: {
      url,
      status: check.status,
      level: check.level,
      pay_to_drift: check.payToDrift,
      live_pay_to: check.livePayTo,
      record_url: check.recordUrl,
      label: check.label,
      live: check.live,
      checked_at: check.checkedAt,
    },
  };
}

export function createServer(options: ServerOptions = {}): Server {
  const server = new Server({ name: "lmx-labs", version: VERSION }, { capabilities: { tools: {} } });
  let client: Promise<LookupClient> | null = null;
  const lookup = (): Promise<LookupClient> => {
    client ??= (async () => new LookupClient({
      endpoint: options.endpoint ?? "https://lmxlabs.app",
      platform: "mcp",
      installId: options.installId === false ? null : options.installId ?? await persistedInstallId(),
      timeoutMs: options.timeoutMs ?? 10_000,
      cacheMs: 3_600_000,
      fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
      now: options.now ?? Date.now,
    }))();
    return client;
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
      name: TOOL_NAME,
      title: "Check an x402 endpoint with LMX Labs",
      description:
        "Before paying an x402 endpoint, ask LMX Labs what it knows: whether a paid correctness check passed or failed, " +
        "whether the endpoint's live 402 matches its listing (including who gets paid), or that it hasn't been tested. " +
        "Free, no key. Never pays or signs anything.",
      inputSchema: {
        type: "object",
        properties: { url: { type: "string", description: "The endpoint's https URL. Any query string is removed before Labs is asked." } },
        required: ["url"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    }],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== TOOL_NAME) {
      return { isError: true, content: [{ type: "text", text: `Unknown tool ${request.params.name}` }] };
    }
    const url = (request.params.arguments as { url?: unknown } | undefined)?.url;
    if (typeof url !== "string" || !/^https:\/\/[^\s]+$/i.test(url.trim())) {
      return { isError: true, content: [{ type: "text", text: "Pass url: the endpoint's full https URL." }] };
    }
    const check = await (await lookup()).check(url.trim());
    const result = describe(url.trim(), check);
    return { content: [{ type: "text", text: result.text }], structuredContent: result.data };
  });

  return server;
}
