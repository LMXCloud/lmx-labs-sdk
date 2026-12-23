/*
 * Reading an x402 challenge without depending on any x402 client library.
 * v2 sends the payment document base64-encoded in a PAYMENT-REQUIRED header; v1 sends it as the 402 body.
 */

export interface PaymentOption {
  scheme: string | null;
  network: string | null;
  asset: string | null;
  payTo: string | null;
  /** Amount in the asset's smallest unit, as the challenge states it. */
  amountAtomic: string | null;
  /** The amount in US dollars when the asset is a known USDC contract; otherwise null. */
  usd: number | null;
}

export interface Challenge {
  x402Version: number | null;
  /** The resource URL the challenge names, when it names one. */
  resource: string | null;
  options: PaymentOption[];
}

/** USDC contracts and mints, lowercased. All use 6 decimals. */
const USDC: ReadonlySet<string> = new Set([
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", // Base
  "0x036cbd53842c5426634e7929541ec2318f3dcf7e", // Base Sepolia
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // Ethereum
  "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359", // Polygon
  "0xaf88d065e77c8cc2239327c5edb3a432268e5831", // Arbitrum
  "0x0b2c639c533813f4aa9d7837caf62653d097ff85", // Optimism
  "epjfwdd5aufqssqem2qn1xzybapc8g4wegggkzwytdt1v", // Solana
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function decodeBase64Json(value: string): unknown {
  try {
    const json = typeof atob === "function"
      ? new TextDecoder().decode(Uint8Array.from(atob(value.trim()), (char) => char.charCodeAt(0)))
      : Buffer.from(value.trim(), "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function usdOf(asset: string | null, amountAtomic: string | null): number | null {
  if (!asset || !amountAtomic || !/^\d+$/.test(amountAtomic)) return null;
  if (!USDC.has(asset.toLowerCase())) return null;
  return Number(amountAtomic) / 1_000_000;
}

/** Reads one entry of a payment document's `accepts` list. */
export function optionOf(raw: unknown): PaymentOption | null {
  if (!isRecord(raw)) return null;
  const asset = text(raw.asset);
  // v2 uses `amount`; v1 used `maxAmountRequired`.
  const amount = text(raw.amount) ?? text(raw.maxAmountRequired);
  const amountAtomic = amount && /^\d+$/.test(amount) ? amount : null;
  return {
    scheme: text(raw.scheme),
    network: text(raw.network),
    asset,
    payTo: text(raw.payTo),
    amountAtomic,
    usd: usdOf(asset, amountAtomic),
  };
}

/** Reads an already decoded payment document (the JSON a 402 carries). Null when it is not one. */
export function challengeOf(document: unknown): Challenge | null {
  if (!isRecord(document) || !Array.isArray(document.accepts)) return null;
  const options = document.accepts.map(optionOf).filter((item): item is PaymentOption => item !== null);
  if (options.length === 0) return null;
  // v2 names the resource at the top level ({ url } or a string); v1 named it on each option.
  const top = isRecord(document.resource) ? text(document.resource.url) : text(document.resource);
  const first = isRecord(document.accepts[0]) ? text(document.accepts[0].resource) : null;
  const resource = top ?? first;
  return {
    x402Version: typeof document.x402Version === "number" ? document.x402Version : null,
    resource,
    options,
  };
}

/** Reads a 402 response without consuming its body (it reads a clone). Null when it is not a readable challenge. */
export async function readChallenge(response: Response): Promise<Challenge | null> {
  if (response.status !== 402) return null;
  const header = response.headers.get("payment-required");
  if (header) {
    const fromHeader = challengeOf(decodeBase64Json(header));
    if (fromHeader) return fromHeader;
  }
  try {
    const body: unknown = await response.clone().json();
    return challengeOf(body);
  } catch {
    return null;
  }
}

/** Whether a request already carries an x402 payment (the paid retry). */
export function carriesPayment(headers: Headers): boolean {
  return headers.has("payment-signature") || headers.has("x-payment");
}
