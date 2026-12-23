/*
 * Local spend caps. Nothing here talks to Labs. A price is held against the caps when a 402 is approved, before
 * anything is signed, so parallel calls cannot pass a cap together. The hold becomes spend when the paid retry
 * settles, and is dropped when it doesn't (or after HOLD_MS). Per UTC day, in memory: pass a `state` object to
 * share it across wrappers or persist it yourself.
 */

export interface Caps {
  /** Most one call may cost, in USD. */
  perCallUsd?: number;
  /** Most one seller (pay-to address, or host when there is none) may receive per UTC day, in USD. */
  perSellerDailyUsd?: number;
  /** Most all calls together may cost per UTC day, in USD. */
  dailyUsd?: number;
  /** When set, only these hosts may be paid. */
  allowHosts?: string[];
  /** These hosts are never paid. */
  denyHosts?: string[];
}

export interface SpendState {
  day: string;
  total: number;
  bySeller: Record<string, number>;
  /** Last price seen per resource URL, in USD. */
  lastPrice: Record<string, number>;
  /** Approved but not yet settled payments. Optional so states saved before holds existed still load. */
  held?: Hold[];
  /** When a paid retry to a URL last came back 402, in ms. Optional so states saved before holds existed still load. */
  refusedAt?: Record<string, number>;
}

export interface Hold {
  url: string;
  seller: string;
  usd: number;
  at: number;
}

/** How long an approved payment counts against the caps if its paid retry never comes back. */
export const HOLD_MS = 120_000;

export function emptyState(): SpendState {
  return { day: "", total: 0, bySeller: {}, lastPrice: {}, held: [], refusedAt: {} };
}

function liveHolds(state: SpendState, now: number): Hold[] {
  state.held = (state.held ?? []).filter((item) => now - item.at < HOLD_MS);
  return state.held;
}

/** Holds a price against the caps until the paid retry comes back. */
export function holdSpend(state: SpendState, hold: Hold): void {
  liveHolds(state, hold.at).push(hold);
}

/** Removes the oldest hold for a URL and returns it, or null. */
export function releaseHold(state: SpendState, url: string, now: number): Hold | null {
  const holds = liveHolds(state, now);
  const index = holds.findIndex((item) => item.url === url);
  if (index === -1) return null;
  return holds.splice(index, 1)[0]!;
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function roll(state: SpendState, now: number): void {
  const today = utcDay(now);
  if (state.day !== today) {
    state.day = today;
    state.total = 0;
    state.bySeller = {};
  }
}

function hostMatches(host: string, list: string[]): boolean {
  const lower = host.toLowerCase();
  return list.some((item) => {
    const entry = item.toLowerCase().replace(/^\*\./, "");
    return lower === entry || lower.endsWith(`.${entry}`);
  });
}

/** Why a call may not be paid, or null when every cap allows it. `usd` null means the price is unknown. */
export function capViolation(caps: Caps, state: SpendState, args: { host: string; seller: string; usd: number | null; now: number }): string | null {
  roll(state, args.now);
  if (caps.denyHosts && hostMatches(args.host, caps.denyHosts)) return `${args.host} is on the deny list`;
  if (caps.allowHosts && !hostMatches(args.host, caps.allowHosts)) return `${args.host} is not on the allow list`;
  const needsPrice = caps.perCallUsd !== undefined || caps.perSellerDailyUsd !== undefined || caps.dailyUsd !== undefined;
  if (args.usd === null) return needsPrice ? "the price is not in a known USDC asset, so caps cannot be checked" : null;
  if (caps.perCallUsd !== undefined && args.usd > caps.perCallUsd) {
    return `$${args.usd} is over the per-call cap of $${caps.perCallUsd}`;
  }
  const holds = liveHolds(state, args.now);
  const heldTotal = holds.reduce((sum, item) => sum + item.usd, 0);
  const heldSeller = holds.filter((item) => item.seller === args.seller).reduce((sum, item) => sum + item.usd, 0);
  const seller = (state.bySeller[args.seller] ?? 0) + heldSeller;
  const total = state.total + heldTotal;
  if (caps.perSellerDailyUsd !== undefined && seller + args.usd > caps.perSellerDailyUsd) {
    return `paying ${args.seller} $${args.usd} would pass today's per-seller cap of $${caps.perSellerDailyUsd} (spent or held $${round(seller)})`;
  }
  if (caps.dailyUsd !== undefined && total + args.usd > caps.dailyUsd) {
    return `$${args.usd} would pass today's cap of $${caps.dailyUsd} (spent or held $${round(total)})`;
  }
  return null;
}

export function recordSpend(state: SpendState, args: { seller: string; usd: number; now: number }): void {
  roll(state, args.now);
  state.total = round(state.total + args.usd);
  state.bySeller[args.seller] = round((state.bySeller[args.seller] ?? 0) + args.usd);
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
