import { capViolation, emptyState, holdSpend, recordSpend, releaseHold, type Caps, type SpendState } from "./caps.js";
import type { Challenge, PaymentOption } from "./challenge.js";
import { LookupClient, NOT_LIVE, unavailable, type LabsCheck } from "./lookup.js";

/*
 * The decision both entry points share: withLabs (wraps fetch) and addLabs (hooks an x402 client). It takes a 402
 * that is about to be paid, applies local caps, price memory and the Labs pre-check, and approves or throws.
 */

export type Policy = "off" | "warn" | "block";
/** "strict" adds to "block": pay only when Labs has seen the endpoint up (or has a passed check) and nothing is wrong. */
export type PrecheckPolicy = Policy | "strict";

export interface LabsOptions {
  /**
   * Check the endpoint against LMX Labs before paying. "warn" (default) reports and pays; "block" refuses only
   * when Labs has a confirmed failed check, or saw the endpoint ask to be paid at a different address than its
   * listing. Labs being slow or down never blocks a payment. "strict" is fail-closed: it also refuses when Labs has
   * no answer (queued or unavailable) or last saw the endpoint down, and pays only after a passed check or a health
   * check that saw the paywall up.
   */
  precheck?: PrecheckPolicy;
  /** Local spend limits, checked before payment. */
  caps?: Caps;
  /** What to do when a resource's price differs from the last price seen for it. Default "warn". */
  priceChange?: Policy;
  /** With caps set, a price in an asset the SDK can't value: "allow" (default, with a warning) or "block". */
  unknownPrice?: "allow" | "block";
  /** Prefer the payment option on this network when a 402 offers several (e.g. "eip155:8453"). */
  network?: string;
  /** Name sent as x-lmx-platform so Labs can count usage. Default "sdk". Platforms embedding the SDK should set their own. */
  platform?: string;
  /**
   * A random ID so Labs can count installs, never anything about you or your wallet. Default: created once and
   * kept in ~/.lmx-labs/install-id (a new one per process where there is no file system). Pass false to send none.
   */
  installId?: string | false;
  /** Labs API base URL. Default https://lmxlabs.app. */
  endpoint?: string;
  /** Pre-check timeout in ms. Default 1000: long enough for a cold lookup, short next to a paid call. */
  timeoutMs?: number;
  /** Pre-check cache in ms. Default one hour. */
  cacheMs?: number;
  /** Called for every 402 the SDK evaluates, with what it decided. */
  onCheck?: (event: LabsEvent) => void;
  /** Called with each warning. Default: console.warn with an [lmx-labs] prefix. */
  onWarning?: (message: string, event: LabsEvent) => void;
  /**
   * After a paid retry to a URL comes back 402 (the payment was refused), refuse new payments to that URL for this
   * long, so an agent can't pay in a loop. Default 10 minutes; 0 turns it off.
   */
  repeatPauseMs?: number;
  /** Spend state to share between wrappers or restore after a restart. */
  state?: SpendState;
  /** For tests: the fetch used for the Labs lookup, and the clock. */
  lookupFetch?: typeof fetch;
  now?: () => number;
}

export type Decision = "pay" | "blocked";

export interface LabsEvent {
  url: string;
  challenge: Challenge;
  option: PaymentOption;
  /** Null when the pre-check is off. */
  check: LabsCheck | null;
  decision: Decision;
  warnings: string[];
  /** Set when decision is "blocked". */
  reason?: BlockReason;
}

export type BlockReason = "precheck" | "cap" | "price_change" | "repeat_402";

/** Thrown before payment when a policy refuses the call. Nothing has been signed or paid. */
export class LabsBlockedError extends Error {
  readonly name = "LabsBlockedError";
  constructor(message: string, readonly reason: BlockReason, readonly event: LabsEvent) {
    super(message);
  }
}

const DEFAULT_ENDPOINT = "https://lmxlabs.app";

/** Canonical form used for caching, price memory and pending spend: no fragment. */
export function canonical(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

/** The install ID kept in ~/.lmx-labs/install-id, created on first use. A fresh one per process without a file system. */
export async function persistedInstallId(): Promise<string | null> {
  const fresh = (): string => (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
  try {
    const [{ readFile, writeFile, mkdir }, os, path] = await Promise.all([import("node:fs/promises"), import("node:os"), import("node:path")]);
    const dir = path.join(os.homedir(), ".lmx-labs");
    const file = path.join(dir, "install-id");
    try {
      const existing = (await readFile(file, "utf8")).trim();
      if (/^[A-Za-z0-9-]{8,64}$/.test(existing)) return existing;
    } catch {
      // No file yet.
    }
    const id = fresh();
    await mkdir(dir, { recursive: true });
    await writeFile(file, `${id}\n`, "utf8");
    return id;
  } catch {
    return fresh();
  }
}

export function pick(challenge: Challenge, network: string | undefined): PaymentOption {
  return (network ? challenge.options.find((option) => option.network === network) : undefined) ?? challenge.options[0]!;
}

export interface Guard {
  /** Resolves when the call may be paid; throws LabsBlockedError when a policy refuses it. Holds the price against the caps. */
  approve(url: string, challenge: Challenge, option: PaymentOption): Promise<LabsEvent>;
  /** What became of an approved payment. "refused" is another 402; "dropped" means nothing was paid. */
  finish(url: string, outcome: "settled" | "refused" | "dropped"): void;
}

/**
 * `sellerNamedUrl` is for callers that only know the URL the 402 itself claims. A seller could name someone else's
 * endpoint there, so "strict" then also refuses a pay-to address that differs from the one Labs saw.
 */
export function createGuard(options: LabsOptions, { sellerNamedUrl = false }: { sellerNamedUrl?: boolean } = {}): Guard {
  const precheck = options.precheck ?? "warn";
  const priceChange = options.priceChange ?? "warn";
  const unknownPrice = options.unknownPrice ?? "allow";
  const now = options.now ?? Date.now;
  const state = options.state ?? emptyState();
  const warn = options.onWarning ?? ((message: string) => console.warn(`[lmx-labs] ${message}`));
  const repeatPauseMs = options.repeatPauseMs ?? 600_000;

  let installId: Promise<string | null> | null = null;
  const install = (): Promise<string | null> => {
    if (options.installId === false) return Promise.resolve(null);
    if (typeof options.installId === "string") return Promise.resolve(options.installId);
    installId ??= persistedInstallId();
    return installId;
  };

  let lookup: LookupClient | null = null;
  const lookupClient = async (): Promise<LookupClient> => {
    lookup ??= new LookupClient({
      endpoint: options.endpoint ?? DEFAULT_ENDPOINT,
      platform: options.platform ?? "sdk",
      installId: await install(),
      timeoutMs: options.timeoutMs ?? 1_000,
      cacheMs: options.cacheMs ?? 3_600_000,
      fetch: options.lookupFetch ?? globalThis.fetch.bind(globalThis),
      now,
    });
    return lookup;
  };

  const approve = async (url: string, challenge: Challenge, option: PaymentOption): Promise<LabsEvent> => {
    const host = (() => {
      try {
        return new URL(url).hostname;
      } catch {
        return "";
      }
    })();
    const seller = option.payTo?.toLowerCase() ?? host;
    const event: LabsEvent = { url, challenge, option, check: null, decision: "pay", warnings: [] };
    const note = (message: string) => {
      event.warnings.push(message);
      warn(message, event);
    };
    let held = false;
    const block = (message: string, reason: BlockReason): never => {
      if (held) releaseHold(state, url, now());
      event.decision = "blocked";
      event.reason = reason;
      options.onCheck?.(event);
      throw new LabsBlockedError(message, reason, event);
    };

    // 0. A payment to this URL was just refused with another 402: don't pay it again yet.
    const refused = state.refusedAt?.[url];
    if (repeatPauseMs > 0 && refused !== undefined && now() - refused < repeatPauseMs) {
      block(`Not paying ${url}: its last paid retry came back 402 ${Math.round((now() - refused) / 1000)} s ago, so the payment was refused`, "repeat_402");
    }

    // 1. Local caps: no network.
    if (options.caps) {
      const violation = capViolation(options.caps, state, { host, seller, usd: option.usd, now: now() });
      if (violation) {
        if (option.usd === null && unknownPrice === "allow" && !/deny list|allow list/.test(violation)) note(`${url}: ${violation}`);
        else block(`Not paying ${url}: ${violation}`, "cap");
      }
    }

    // Hold the price against the caps now, before any await, so parallel calls can't pass a cap together.
    if (option.usd !== null) {
      holdSpend(state, { url, seller, usd: option.usd, at: now() });
      held = true;
    }

    // 2. Price memory: no network.
    if (priceChange !== "off" && option.usd !== null) {
      const last = state.lastPrice[url];
      if (last !== undefined && last !== option.usd) {
        const message = `${url} now asks $${option.usd}; it asked $${last} last time`;
        if (priceChange === "block") block(`Not paying ${url}: ${message}`, "price_change");
        note(message);
      }
      state.lastPrice[url] = option.usd;
    }

    // 3. Labs pre-check: one lookup, fails open.
    if (precheck !== "off") {
      const check = /^https?:\/\//i.test(url)
        ? await (await lookupClient()).check(url)
        : unavailable("the 402 names no URL to look up", 0);
      event.check = check;
      const danger = check.status === "fail"
        ? `LMX Labs has a failed paid check on file for ${url}${check.recordUrl ? ` (${check.recordUrl})` : ""}`
        : check.payToDrift
          ? `LMX Labs saw ${url} ask to be paid at a different address than its listing`
          : null;
      const strict = precheck === "strict";
      if (danger) {
        if (precheck === "block" || strict) block(`Not paying: ${danger}`, "precheck");
        note(danger);
      }
      if (check.live && NOT_LIVE.has(check.live)) {
        const message = `LMX Labs last saw ${url} ${check.live.replace("_", " ")}${check.checkedAt ? ` (${check.checkedAt})` : ""}`;
        if (strict) block(`Not paying: ${message}`, "precheck");
        note(message);
      }
      if (strict && check.status !== "pass" && check.live !== "up") {
        block(`Not paying ${url}: strict pre-check needs a passed check or a health check that saw it up, and LMX Labs answered ${check.status}${check.error ? ` (${check.error})` : ""}`, "precheck");
      }
      if (check.livePayTo && option.payTo && check.livePayTo.toLowerCase() !== option.payTo.toLowerCase()) {
        const message = `${url} asks to be paid at ${option.payTo}, but LMX Labs last saw ${check.livePayTo}`;
        if (strict && sellerNamedUrl) block(`Not paying: ${message}`, "precheck");
        note(message);
      }
    }

    options.onCheck?.(event);
    return event;
  };

  const finish = (url: string, outcome: "settled" | "refused" | "dropped"): void => {
    const at = now();
    const hold = releaseHold(state, url, at);
    if (hold && outcome === "settled") recordSpend(state, { seller: hold.seller, usd: hold.usd, now: at });
    if (outcome === "refused") (state.refusedAt ??= {})[url] = at;
  };

  return { approve, finish };
}
