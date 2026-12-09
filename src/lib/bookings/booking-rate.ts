/**
 * Per-traveller limits on hotel search and prebook, enforced in Postgres by
 * `consume_booking_rate` (migration `20261205090000_booking_payments_and_rate_limits`).
 * The limits live in that function, never in the request; these copies exist
 * only for wording and are pinned against the migration by a test.
 *
 * Fails open: if the limiter itself is broken (function missing, database
 * unreachable) the request goes ahead and the failure is reported, the same
 * rule as the AI quota. A real "limit reached" is never ignored.
 */

export const BOOKING_RATE_LIMITS = { search: 60, prebook: 20 } as const
export type BookingRateKind = keyof typeof BOOKING_RATE_LIMITS

export type BookingRateDecision =
  | { allowed: true }
  | { allowed: false; message: string }
  /** The limiter couldn't answer; the caller goes ahead and reports `error`. */
  | { allowed: true; failedOpen: true; error: unknown }

interface RpcClient {
  rpc(fn: "consume_booking_rate", args: { p_kind: string }): PromiseLike<{ data: unknown; error: unknown }>
}

/** "in 1 minute", "in 12 minutes", "in about an hour". Always rounded up. */
export function retryWording(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60))
  if (minutes >= 55) return "in about an hour"
  return minutes === 1 ? "in 1 minute" : `in ${minutes} minutes`
}

export function rateLimitMessage(kind: BookingRateKind, retryAfterSeconds: number): string {
  const what = kind === "search" ? "hotel searches" : "price checks"
  return `You've reached the limit of ${BOOKING_RATE_LIMITS[kind]} ${what} an hour. Please try again ${retryWording(retryAfterSeconds)}.`
}

/** Reads the function's answer. Anything unreadable counts as the limiter failing, not as a refusal. */
export function parseRateResponse(kind: BookingRateKind, data: unknown): BookingRateDecision | null {
  if (!data || typeof data !== "object") return null
  const d = data as Record<string, unknown>
  if (d.allowed === true) return { allowed: true }
  if (d.allowed === false) {
    const retry = typeof d.retry_after_seconds === "number" && Number.isFinite(d.retry_after_seconds) ? d.retry_after_seconds : 3600
    return { allowed: false, message: rateLimitMessage(kind, retry) }
  }
  return null
}

/** Spends one slot of `kind` for the signed-in traveller (their own client: the function uses `auth.uid()`). */
export async function consumeBookingRate(supabase: RpcClient, kind: BookingRateKind): Promise<BookingRateDecision> {
  try {
    const { data, error } = await supabase.rpc("consume_booking_rate", { p_kind: kind })
    if (error) return { allowed: true, failedOpen: true, error }
    return parseRateResponse(kind, data) ?? { allowed: true, failedOpen: true, error: new Error("Unreadable booking rate response.") }
  } catch (error) {
    return { allowed: true, failedOpen: true, error }
  }
}
