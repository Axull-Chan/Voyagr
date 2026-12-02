import type { SupabaseClient } from "@supabase/supabase-js"

import type { Database } from "@/types/database.types"
import type { EnabledBookingConfig, findBookingByReference } from "@/integrations/liteapi/client"
import {
  MAX_PROVIDER_CHECKS_PER_RUN,
  MAX_RETENTION_CLEARS_PER_RUN,
  MAX_STAY_REPAIRS_PER_RUN,
  isStuckBooking,
  needsStayRepair,
  recheckDue,
  retentionExpired,
  shouldEscalate,
} from "@/lib/bookings/booking-maintenance"
import {
  settlePendingBooking,
  syncBookedToTrip,
  transition,
  type BookingRow,
} from "@/features/bookings/services/booking-lifecycle"
import { reportBookingError } from "@/features/bookings/services/report-booking"

/**
 * One run of the scheduled booking job. Three passes, each capped:
 *
 * 1. **Unknown outcomes**: re-check `pending_confirmation` (and stuck `booking`)
 *    bookings with the provider on the backoff in `lib/bookings/booking-maintenance`,
 *    settle the ones the provider answers for, and escalate (once) the ones
 *    still unknown after 72 hours. Skipped entirely when booking isn't enabled.
 * 2. **Stay repair**: a booked, still-active booking whose stay never made it
 *    onto the trip gets the trip sync run again.
 * 3. **Retention**: guest name and email cleared 30 days after the stay or
 *    after the booking ended.
 *
 * Runs with the service-role client only (there is no session); every write is
 * scoped to the booking's own owner and is a compare-and-set where status
 * matters. Never throws: a failure in one booking is reported and the run moves
 * on. Stops starting provider calls once `deadline` has passed.
 */

type Client = SupabaseClient<Database>

export interface MaintenanceDeps {
  service: Client
  /** Null when booking is switched off: unknown outcomes are left alone, the rest still runs. */
  cfg: EnabledBookingConfig | null
  now?: Date
  /** Epoch ms after which no new provider call is started. */
  deadline?: number
  findBooking?: typeof findBookingByReference
}

export interface MaintenanceSummary {
  checked: number
  booked: number
  failed: number
  stillUnknown: number
  escalated: number
  repaired: number
  cleared: number
  errors: number
  skippedForTime: number
}

const UNKNOWN_COLUMNS =
  "id, user_id, status, mode, created_at, updated_at, recheck_attempts, last_rechecked_at, escalated_at, idempotency_key, trip_id, hotel_id, check_out"

export async function runBookingMaintenance(deps: MaintenanceDeps): Promise<MaintenanceSummary> {
  const now = deps.now ?? new Date()
  const deadline = deps.deadline ?? Number.POSITIVE_INFINITY
  const summary: MaintenanceSummary = {
    checked: 0,
    booked: 0,
    failed: 0,
    stillUnknown: 0,
    escalated: 0,
    repaired: 0,
    cleared: 0,
    errors: 0,
    skippedForTime: 0,
  }
  const service = deps.service
  const fail = async (error: unknown, step: "recheck" | "escalation" | "apply-booked" | "pii-cleanup", row?: Partial<BookingRow>) => {
    summary.errors += 1
    await reportBookingError(error, step, { row })
  }

  // 1. Unknown outcomes ---------------------------------------------------------
  const { data: unknownRows, error: unknownError } = await service
    .from("hotel_bookings")
    .select(UNKNOWN_COLUMNS)
    .in("status", ["booking", "pending_confirmation"])
    .order("created_at", { ascending: true })
    .limit(100)
  if (unknownError) await fail(unknownError, "recheck")

  for (const row of (unknownRows ?? []) as BookingRow[]) {
    try {
      // Escalate first: it doesn't need the provider, and must happen even when
      // booking is switched off or this run is out of time.
      if (shouldEscalate(row, now)) {
        const marked = await service
          .from("hotel_bookings")
          .update({ escalated_at: now.toISOString() })
          .eq("id", row.id)
          .eq("user_id", row.user_id)
          .is("escalated_at", null)
          .select("id")
        if ((marked.data ?? []).length === 1) {
          summary.escalated += 1
          await reportBookingError(
            new Error(`Booking still unconfirmed after 72 hours (status ${row.status}, ${row.recheck_attempts} checks)`),
            "escalation",
            { row }
          )
        }
      }

      if (!deps.cfg || !recheckDue(row, now) || summary.checked >= MAX_PROVIDER_CHECKS_PER_RUN) continue
      if (Date.now() >= deadline) {
        summary.skippedForTime += 1
        continue
      }

      // A `booking` row whose request died is an unknown outcome like any other.
      if (isStuckBooking(row, now)) {
        await transition(service, row.user_id, row.id, "booking", { status: "pending_confirmation" })
      }

      summary.checked += 1
      const outcome = await settlePendingBooking(
        { service, supabase: service, cfg: deps.cfg, findBooking: deps.findBooking },
        row.user_id,
        row.id
      )
      if (outcome.kind === "booked") summary.booked += 1
      else if (outcome.kind === "failed") summary.failed += 1
      else if (outcome.kind === "unknown") {
        summary.stillUnknown += 1
        if (outcome.lookupFailed) summary.errors += 1
        // Count the attempt for the backoff (only while it is still pending).
        await service
          .from("hotel_bookings")
          .update({ recheck_attempts: row.recheck_attempts + 1, last_rechecked_at: now.toISOString() })
          .eq("id", row.id)
          .eq("user_id", row.user_id)
          .eq("status", "pending_confirmation")
      }
    } catch (error) {
      await fail(error, "recheck", row)
    }
  }

  // 2. Stay repair ----------------------------------------------------------------
  const { data: repairRows, error: repairError } = await service
    .from("hotel_bookings")
    .select("id, user_id, status, trip_id, hotel_id, check_out")
    .eq("status", "booked")
    .is("hotel_id", null)
    .gte("check_out", now.toISOString().slice(0, 10))
    .limit(MAX_STAY_REPAIRS_PER_RUN * 5)
  if (repairError) await fail(repairError, "apply-booked")
  let repairs = 0
  for (const row of (repairRows ?? []) as BookingRow[]) {
    if (repairs >= MAX_STAY_REPAIRS_PER_RUN || !needsStayRepair(row, now)) continue
    repairs += 1
    // Reports its own failures (booking:apply-booked).
    if (await syncBookedToTrip({ supabase: service, service }, row.user_id, row.id, row)) summary.repaired += 1
    else summary.errors += 1
  }

  // 3. Retention ------------------------------------------------------------------
  const { data: retentionRows, error: retentionError } = await service
    .from("hotel_bookings")
    .select("id, user_id, status, check_out, cancelled_at, updated_at, pii_cleared_at")
    .in("status", ["booked", "cancelled", "failed"])
    .is("pii_cleared_at", null)
    .order("updated_at", { ascending: true })
    .limit(MAX_RETENTION_CLEARS_PER_RUN * 2)
  if (retentionError) await fail(retentionError, "pii-cleanup")
  let clears = 0
  for (const row of (retentionRows ?? []) as BookingRow[]) {
    if (clears >= MAX_RETENTION_CLEARS_PER_RUN || !retentionExpired(row, now)) continue
    clears += 1
    // Also stamps rows that never held guest details, so they leave this queue.
    const { error } = await service
      .from("hotel_bookings")
      .update({ guest_first_name: null, guest_last_name: null, guest_email: null, pii_cleared_at: now.toISOString() })
      .eq("id", row.id)
      .eq("user_id", row.user_id)
      .eq("status", row.status)
      .is("pii_cleared_at", null)
    if (error) await fail(error, "pii-cleanup", { id: row.id })
    else summary.cleared += 1
  }

  return summary
}
