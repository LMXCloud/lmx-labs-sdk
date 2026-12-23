import { carriesPayment, readChallenge } from "./challenge.js";
import { canonical, createGuard, pick, type LabsOptions } from "./guard.js";

export type { Caps, Hold, SpendState } from "./caps.js";
export type { Challenge, PaymentOption } from "./challenge.js";
export type { CheckStatus, LabsCheck } from "./lookup.js";
export type { BlockReason, Decision, LabsEvent, LabsOptions, Policy, PrecheckPolicy } from "./guard.js";
export { emptyState, HOLD_MS } from "./caps.js";
export { readChallenge } from "./challenge.js";
export { LabsBlockedError, persistedInstallId } from "./guard.js";
export { addLabs, type X402ClientLike } from "./hook.js";
export { endpointOf, interpret, LookupClient, NOT_LIVE } from "./lookup.js";

/** fetch's first argument. Spelled out because RequestInfo is a DOM type and this package targets Node too. */
type FetchInput = string | URL | Request;

function urlOf(input: FetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function headersOf(input: FetchInput, init?: RequestInit): Headers {
  if (init?.headers) return new Headers(init.headers);
  if (typeof Request !== "undefined" && input instanceof Request) return input.headers;
  return new Headers();
}

/**
 * Wraps the fetch your x402 client pays with. Pass the result to your payment wrapper, for example
 * `wrapFetchWithPayment(withLabs(fetch), client)`. The SDK sees each 402 before it is paid, checks it, and either
 * hands it on to be paid or throws LabsBlockedError. It never signs, never holds funds, and never sends request
 * or response contents anywhere; the only call it makes is the Labs lookup (none with precheck "off").
 */
export function withLabs(base: typeof fetch = globalThis.fetch, options: LabsOptions = {}): typeof fetch {
  const guard = createGuard(options);

  const wrapped = async (input: FetchInput, init?: RequestInit): Promise<Response> => {
    const url = canonical(urlOf(input));
    const paidRetry = carriesPayment(headersOf(input, init));
    const response = await base(input, init);

    if (paidRetry) {
      const settled = response.ok || response.headers.has("payment-response") || response.headers.has("x-payment-response");
      guard.finish(url, settled ? "settled" : response.status === 402 ? "refused" : "dropped");
      return response;
    }
    if (response.status !== 402) return response;

    const challenge = await readChallenge(response);
    if (!challenge) return response;
    await guard.approve(url, challenge, pick(challenge, options.network));
    return response;
  };
  return wrapped as typeof fetch;
}
