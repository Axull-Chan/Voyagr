import { reportServerError } from "@/lib/monitoring/report-server"
import type { ErrorSeverity } from "@/lib/monitoring/error-model"
import {
  BOOKING_STEP_SEVERITY,
  bookingContext,
  bookingSensitiveValues,
  scrubBookingError,
  type BookingSensitiveFields,
  type BookingStep,
} from "@/lib/bookings/booking-errors"

/**
 * The one way booking code reports a failure: `booking:<step>` context, the
 * step's default severity unless the caller knows better, and the row's own
 * sensitive values (guest details, provider ids, idempotency key) scrubbed from
 * the message and stack before anything is logged or stored. Never throws.
 */
export async function reportBookingError(
  error: unknown,
  step: BookingStep,
  options: {
    row?: BookingSensitiveFields | null
    /** Other values known to the caller that must not be reported (e.g. the guest form). */
    alsoRedact?: readonly (string | null | undefined)[]
    severity?: ErrorSeverity
    qualifier?: string
  } = {}
): Promise<void> {
  const values = [
    ...bookingSensitiveValues(options.row),
    ...(options.alsoRedact ?? []).filter((v): v is string => typeof v === "string" && v.trim().length > 0),
  ]
  await reportServerError(scrubBookingError(error, values), {
    context: bookingContext(step, options.qualifier),
    severity: options.severity ?? BOOKING_STEP_SEVERITY[step],
  })
}
