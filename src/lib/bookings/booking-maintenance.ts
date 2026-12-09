/**
 * The rules the scheduled booking job runs by (`/api/cron/bookings`, every 10
 * minutes). Pure and tested; the job itself only carries them out.
 *
 *  - **Unknown outcomes** (`pending_confirmation`, or `booking` older than
 *    `STUCK_BOOKING_MINUTES`, which means the request that was booking it died)
 *    are re-checked with the provider on a backoff: 10 min, 20, 40, 80, 160,
 *    then every 6 hours. A booking is never marked failed unless the provider
 *    says so.
 *  - **Escalation:** still unknown `escalateAfterHours(mode)` after the booking
 *    was started (1 hour for a live booking, where a real card was charged; 72
 *    for a test booking) -> one error report, and the checkout page tells the
 *    traveller to contact the hotel before booking elsewhere.
 *  - **Retention:** the guest's name and email are cleared
 *    `GUEST_DETAILS_RETENTION_DAYS` after check-out (booked) or after the
 *    booking ended (cancelled / failed). In-flight bookings keep them.
 */

export const STUCK_BOOKING_MINUTES = 5
export const RECHECK_BASE_MINUTES = 10
export const RECHECK_MAX_MINUTES = 6 * 60
/** Test bookings: nobody paid, so there is no hurry. */
export const ESCALATE_AFTER_HOURS = 72
/** Live bookings: a real card was charged, so a person looks within the hour. */
export const LIVE_ESCALATE_AFTER_HOURS = 1
export const GUEST_DETAILS_RETENTION_DAYS = 30

/** Per run, so one run stays well inside the route's time limit and the provider's rate limits. */
export const MAX_PROVIDER_CHECKS_PER_RUN = 10
export const MAX_STAY_REPAIRS_PER_RUN = 10
export const MAX_RETENTION_CLEARS_PER_RUN = 200

const MINUTE = 60_000
const DAY = 86_400_000

export interface UnknownOutcomeRow {
  status: string
  created_at: string
  updated_at: string
  recheck_attempts: number
  last_rechecked_at: string | null
}

/** Minutes to wait after the `attempts`-th check before the next one. */
export function recheckDelayMinutes(attempts: number): number {
  if (attempts <= 0) return 0
  return Math.min(RECHECK_BASE_MINUTES * 2 ** (attempts - 1), RECHECK_MAX_MINUTES)
}

/** A `booking` row whose request has evidently died (nothing has touched it for a while). */
export function isStuckBooking(row: Pick<UnknownOutcomeRow, "status" | "updated_at">, now: Date): boolean {
  if (row.status !== "booking") return false
  const t = Date.parse(row.updated_at)
  return !Number.isNaN(t) && now.getTime() - t >= STUCK_BOOKING_MINUTES * MINUTE
}

/** Whether the job should ask the provider about this booking now. */
export function recheckDue(row: UnknownOutcomeRow, now: Date): boolean {
  if (row.status === "booking") return isStuckBooking(row, now)
  if (row.status !== "pending_confirmation") return false
  if (!row.last_rechecked_at) return true
  const last = Date.parse(row.last_rechecked_at)
  if (Number.isNaN(last)) return true
  return now.getTime() - last >= recheckDelayMinutes(row.recheck_attempts) * MINUTE
}

/** The escalation window for a booking's mode. Anything not plainly a test booking gets the live window. */
export function escalateAfterHours(mode: string): number {
  return mode === "sandbox" ? ESCALATE_AFTER_HOURS : LIVE_ESCALATE_AFTER_HOURS
}

/** Unknown for longer than the escalation window for its mode. */
export function isOverdue(row: { created_at: string; mode: string }, now: Date): boolean {
  const t = Date.parse(row.created_at)
  return !Number.isNaN(t) && now.getTime() - t >= escalateAfterHours(row.mode) * 60 * MINUTE
}

export function shouldEscalate(
  row: Pick<UnknownOutcomeRow, "status" | "created_at"> & { mode: string; escalated_at: string | null },
  now: Date
): boolean {
  return (row.status === "pending_confirmation" || row.status === "booking") && row.escalated_at === null && isOverdue(row, now)
}

export interface RetentionRow {
  status: string
  check_out: string
  cancelled_at: string | null
  updated_at: string
  pii_cleared_at: string | null
}

/**
 * When the guest's details for this booking may be cleared, or null while it
 * is still in progress. Booked: 30 days after check-out (end of that day, UTC).
 * Cancelled: 30 days after it was cancelled. Failed: 30 days after it last
 * changed (a failed row is final, so that is when it failed).
 */
export function retentionEndsAt(row: RetentionRow): Date | null {
  const plus = (t: number) => new Date(t + GUEST_DETAILS_RETENTION_DAYS * DAY)
  if (row.status === "booked") {
    const checkout = Date.parse(`${row.check_out}T00:00:00Z`)
    return Number.isNaN(checkout) ? null : plus(checkout + DAY)
  }
  if (row.status === "cancelled") {
    const t = Date.parse(row.cancelled_at ?? row.updated_at)
    return Number.isNaN(t) ? null : plus(t)
  }
  if (row.status === "failed") {
    const t = Date.parse(row.updated_at)
    return Number.isNaN(t) ? null : plus(t)
  }
  return null
}

export function retentionExpired(row: RetentionRow, now: Date): boolean {
  if (row.pii_cleared_at !== null) return false
  const ends = retentionEndsAt(row)
  return ends !== null && now.getTime() >= ends.getTime()
}

/** A booked stay that should be on its trip but isn't linked (the trip sync failed). Active stays only. */
export function needsStayRepair(
  row: { status: string; trip_id: string | null; hotel_id: string | null; check_out: string },
  now: Date
): boolean {
  return (
    row.status === "booked" &&
    row.trip_id !== null &&
    row.hotel_id === null &&
    row.check_out >= now.toISOString().slice(0, 10)
  )
}
