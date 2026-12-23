/*
 * The Labs pre-check: one GET to the free lookup API, with a hard timeout and a cache.
 * It never throws. Anything that goes wrong becomes { status: "unavailable" } and the payment goes ahead.
 */

export type CheckStatus =
  /** A public paid correctness check passed. */
  | "pass"
  /** A public paid correctness check failed (confirmed, with a citation). */
  | "fail"
  /** A paid check exists but the seller has not agreed to be named, so the verdict is private. */
  | "private"
  /** No paid check; Labs' unpaid health check of the paywall is all there is. */
  | "health"
  /** Labs had not checked this endpoint yet; it is queued for the next health run. */
  | "queued"
  /** Labs could not answer in time, or answered with something unusable. Treated as no signal. */
  | "unavailable";

export interface LabsCheck {
  status: CheckStatus;
  /** 1 = paid correctness check on file, 0 = unpaid health check only, null = neither. */
  level: 1 | 0 | null;
  /** Labs' live view of the listing differs on who gets paid (severity high). */
  payToDrift: boolean;
  /** The pay-to address Labs last saw in this endpoint's live 402, if any. */
  livePayTo: string | null;
  /** Link to the public record, when there is one. */
  recordUrl: string | null;
  label: string | null;
  /**
   * What Labs' last unpaid health check saw: "up", or why not ("down", "gone", "not_x402", "broken_402",
   * "rejected", "rate_limited"). Null when Labs has no health check on file.
   */
  live: string | null;
  /** When that health check ran (ISO time), or null. */
  checkedAt: string | null;
  /** Why the check is unavailable, for logs. */
  error?: string;
  /** Milliseconds the lookup took (0 when served from cache). */
  ms: number;
}

export interface LookupOptions {
  endpoint: string;
  platform: string;
  installId: string | null;
  timeoutMs: number;
  cacheMs: number;
  fetch: typeof fetch;
  now: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A check that carries no signal, with the reason. */
export function unavailable(error: string, ms: number): LabsCheck {
  return { status: "unavailable", level: null, payToDrift: false, livePayTo: null, recordUrl: null, label: null, live: null, checkedAt: null, error, ms };
}

/** Health statuses that mean the endpoint was not taking payments when Labs last looked. */
export const NOT_LIVE: ReadonlySet<string> = new Set(["down", "gone", "not_x402", "broken_402"]);

/** Turns an lmx.lookup/1 response into a check. Exported for tests. */
export function interpret(body: unknown, ms: number, base: string): LabsCheck {
  if (!isRecord(body) || body.schema !== "lmx.lookup/1" || typeof body.kind !== "string") {
    return unavailable("not an lmx.lookup/1 response", ms);
  }
  const paid = isRecord(body.paid_check) ? body.paid_check : null;
  const health = isRecord(body.health) ? body.health : null;
  const drift = Array.isArray(health?.drift) ? health.drift : [];
  const payToDrift = drift.some((item) => isRecord(item) && item.field === "payTo" && item.severity === "high");
  const terms = isRecord(health?.terms) ? health.terms : null;
  const record = typeof paid?.record_url === "string" ? paid.record_url : null;
  const common = {
    payToDrift,
    livePayTo: typeof terms?.pay_to === "string" ? terms.pay_to : null,
    recordUrl: record ? (record.startsWith("/") ? `${base}${record}` : record) : null,
    label: typeof body.label === "string" ? body.label : null,
    live: typeof health?.status === "string" ? health.status : null,
    checkedAt: typeof health?.checked_at === "string" ? health.checked_at : null,
    ms,
  };
  switch (body.kind) {
    case "paid":
      return { ...common, level: 1, status: paid?.verdict === "fail" ? "fail" : paid?.verdict === "pass" ? "pass" : "private" };
    case "paid_private":
      return { ...common, level: 1, status: "private" };
    case "health":
    case "first_look":
      return { ...common, level: 0, status: "health" };
    case "queued":
      return { ...common, level: null, status: "queued" };
    default:
      return unavailable(`lookup answered ${String(body.kind)}`, ms);
  }
}

/** The endpoint a URL points at: no query string, fragment or login. This is all Labs is ever sent. */
export function endpointOf(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.search = "";
    parsed.hash = "";
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url.replace(/[?#][\s\S]*$/, "");
  }
}

export class LookupClient {
  private readonly cache = new Map<string, { at: number; check: LabsCheck }>();

  constructor(private readonly options: LookupOptions) {}

  async check(url: string): Promise<LabsCheck> {
    const endpoint = endpointOf(url);
    const now = this.options.now();
    const cached = this.cache.get(endpoint);
    if (cached && now - cached.at < this.options.cacheMs) return { ...cached.check, ms: 0 };

    const base = this.options.endpoint.replace(/\/+$/, "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
    const started = this.options.now();
    try {
      const headers: Record<string, string> = { "x-lmx-platform": this.options.platform, accept: "application/json" };
      if (this.options.installId) headers["x-lmx-install"] = this.options.installId;
      const response = await this.options.fetch(`${base}/api/lookup?url=${encodeURIComponent(endpoint)}`, { headers, signal: controller.signal });
      const ms = this.options.now() - started;
      if (!response.ok) return unavailable(`lookup returned HTTP ${response.status}`, ms);
      const check = interpret(await response.json(), ms, base);
      // Queued answers change after the next health run, so they are not cached for long.
      if (check.status !== "unavailable") this.cache.set(endpoint, { at: now, check });
      return check;
    } catch (error) {
      const ms = this.options.now() - started;
      return unavailable(controller.signal.aborted ? `no answer within ${this.options.timeoutMs} ms` : error instanceof Error ? error.message : String(error), ms);
    } finally {
      clearTimeout(timer);
    }
  }
}
