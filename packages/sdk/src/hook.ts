import { challengeOf, optionOf } from "./challenge.js";
import { canonical, createGuard, LabsBlockedError, type LabsOptions } from "./guard.js";

/*
 * The same check as withLabs, attached to an x402 client through its own payment hooks. Use it where you hand a
 * client to something else that does the fetching (an MCP client, a framework), so there is no fetch to wrap.
 * Typed structurally: this package depends on no x402 library.
 */

interface CreationContext {
  paymentRequired: unknown;
  selectedRequirements: unknown;
}

interface ResponseContext {
  paymentPayload: unknown;
  requirements: unknown;
  delivered?: boolean;
  settleResponse?: { success?: boolean };
  paymentRequired?: unknown;
}

/** The part of @x402/core's x402Client that addLabs uses. */
export interface X402ClientLike {
  onBeforePaymentCreation(hook: (context: CreationContext) => Promise<void | { abort: true; reason: string }>): unknown;
  onPaymentCreationFailure(hook: (context: CreationContext) => Promise<void>): unknown;
  onPaymentResponse(hook: (context: ResponseContext) => Promise<void>): unknown;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

/** The URL a payment is for, as the seller's 402 names it: v2 on the document, v1 on the requirement. */
function urlFor(document: unknown, requirement: unknown): string {
  const resource = field(document, "resource");
  const named = [field(resource, "url"), resource, field(requirement, "resource")].find((item) => typeof item === "string" && item !== "");
  // With no URL there is nothing to look up, but caps still apply, keyed on who gets paid.
  return typeof named === "string" ? canonical(named) : `unnamed:${String(field(requirement, "payTo"))}`;
}

/**
 * Adds the Labs check and local caps to an x402 client, and returns the same client. A refused payment aborts before
 * anything is signed; the client then throws "Payment creation aborted: …" with the reason.
 *
 * The client only tells its hooks the URL the seller's 402 names, not the one that was requested. When you control
 * the fetch, prefer withLabs, which sees the real URL. Use one or the other, not both.
 */
export function addLabs<T extends X402ClientLike>(client: T, options: LabsOptions = {}): T {
  const guard = createGuard(options, { sellerNamedUrl: true });
  // Keyed on the decoded 402, which is new for every call. The context object itself isn't stable across client versions.
  const approved = new WeakSet<object>();

  client.onBeforePaymentCreation(async (context) => {
    const call = context.paymentRequired as object;
    approved.delete(call);
    const option = optionOf(context.selectedRequirements);
    if (!option) return;
    const challenge = challengeOf(context.paymentRequired) ?? { x402Version: null, resource: null, options: [option] };
    try {
      await guard.approve(urlFor(context.paymentRequired, context.selectedRequirements), challenge, option);
      approved.add(call);
    } catch (error) {
      if (error instanceof LabsBlockedError) return { abort: true, reason: error.message };
      throw error;
    }
  });

  // Signing failed after approval, so nothing was paid.
  client.onPaymentCreationFailure(async (context) => {
    if (approved.delete(context.paymentRequired as object)) guard.finish(urlFor(context.paymentRequired, context.selectedRequirements), "dropped");
  });

  client.onPaymentResponse(async (context) => {
    const url = urlFor(context.paymentPayload, context.requirements);
    if (context.settleResponse?.success || context.delivered) guard.finish(url, "settled");
    else if (context.settleResponse || context.paymentRequired) guard.finish(url, "refused");
    // Otherwise the connection broke and the payment may have gone through: keep the hold until it expires.
  });

  return client;
}
