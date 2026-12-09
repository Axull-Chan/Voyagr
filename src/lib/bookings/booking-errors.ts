import { redactPersonalValues } from "@/integrations/core/http"
import { serialiseError, type ErrorSeverity } from "@/lib/monitoring/error-model"

/**
 * How booking failures are named and cleaned before they are reported.
 *
 * Every booking report has the context `booking:<step>` (one list, so a query
 * over `error_events` can find all of them with `context like 'booking:%'`) and a
 * default severity per step: "warning" where the outcome is outside our control
 * and nothing was lost (a provider being slow or refusing), "error" where our
 * own data may now be wrong or a person needs to look (the trip didn't update, a
 * booking has been unconfirmed for days, a cleanup failed).
 *
 * What a report may never carry: the guest's name, email or phone, the
 * provider's ids (booking, prebook, rate/offer, hotel), the confirmation code,
 * our idempotency key, or the payment transaction id. Messages are scrubbed of every such value the row
 * holds, on top of the email pattern every report already goes through.
 */

export const BOOKING_STEPS = [
  "search",
  "select",
  "prebook",
  "accept-price",
  "book",
  "resolve",
  "cancel",
  "discard",
  "add-to-trip",
  "apply-booked",
  "apply-cancelled",
  "recheck",
  "escalation",
  "pii-cleanup",
  "not-sandbox",
  "save-guest",
  "invoice",
  "rate-limit",
] as const

export type BookingStep = (typeof BOOKING_STEPS)[number]

export const BOOKING_STEP_SEVERITY: Record<BookingStep, ErrorSeverity> = {
  search: "warning",
  select: "error",
  prebook: "warning",
  "accept-price": "error",
  book: "warning",
  resolve: "warning",
  cancel: "error",
  discard: "error",
  "add-to-trip": "error",
  "apply-booked": "error",
  "apply-cancelled": "error",
  recheck: "warning",
  escalation: "error",
  "pii-cleanup": "error",
  "not-sandbox": "error",
  "save-guest": "error",
  invoice: "warning",
  "rate-limit": "error",
}

/** "booking:book", or "booking:book:unknown" with a short, fixed qualifier. */
export function bookingContext(step: BookingStep, qualifier?: string): string {
  return qualifier ? `booking:${step}:${qualifier}` : `booking:${step}`
}

/** The fields of a booking row whose values must never appear in a report. */
export interface BookingSensitiveFields {
  guest_first_name?: string | null
  guest_last_name?: string | null
  guest_email?: string | null
  booking_id?: string | null
  prebook_id?: string | null
  rate_id?: string | null
  provider_hotel_id?: string | null
  confirmation_code?: string | null
  idempotency_key?: string | null
  payment_transaction_id?: string | null
}

export function bookingSensitiveValues(row: BookingSensitiveFields | null | undefined): string[] {
  if (!row) return []
  return [
    row.guest_first_name,
    row.guest_last_name,
    row.guest_email,
    row.booking_id,
    row.prebook_id,
    row.rate_id,
    row.provider_hotel_id,
    row.confirmation_code,
    row.idempotency_key,
    row.payment_transaction_id,
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0)
}

/**
 * A plain Error carrying the original's name, message (cause folded in) and
 * stack, with every sensitive value removed. The cause is not kept as an object,
 * so nothing unscrubbed can be read back out of it.
 */
export function scrubBookingError(error: unknown, values: readonly string[]): Error {
  const s = serialiseError(error)
  const scrubbed = new Error(redactPersonalValues(s.message, values))
  scrubbed.name = s.name
  scrubbed.stack = s.stack === null ? undefined : redactPersonalValues(s.stack, values)
  return scrubbed
}
