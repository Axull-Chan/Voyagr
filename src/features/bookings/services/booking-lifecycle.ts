import type { SupabaseClient } from "@supabase/supabase-js"

import type { Database, Json, Tables, TablesUpdate } from "@/types/database.types"
import {
  findBookingByReference,
  type BookingRecord,
  type EnabledBookingConfig,
} from "@/integrations/liteapi/client"
import type { BookingStatus } from "@/lib/bookings/booking-state"
import { applyBookedStay } from "@/features/bookings/services/apply-booking"
import { reportBookingError } from "@/features/bookings/services/report-booking"

/**
 * Booking steps that don't need a signed-in session, shared by the server
 * actions (which pass the traveller's own client) and the scheduled maintenance
 * job (which has no session and passes the service-role client for both).
 *
 * Every write to `hotel_bookings` goes through `service` and is scoped to the
 * booking's owner (`userId`), and every status change is a compare-and-set, so
 * a job and a traveller acting on the same booking at once can't both win.
 */

type Client = SupabaseClient<Database>
export type BookingRow = Tables<"hotel_bookings">

export async function loadOwnBooking(service: Client, userId: string, bookingId: string): Promise<BookingRow | null> {
  const { data, error } = await service
    .from("hotel_bookings")
    .select("*")
    .eq("id", bookingId)
    .eq("user_id", userId)
    .maybeSingle()
  if (error) throw error
  return data
}

/** Compare-and-set: changes the row only if it is still in `from`. True when it did. */
export async function transition(
  service: Client,
  userId: string,
  bookingId: string,
  from: BookingStatus,
  patch: TablesUpdate<"hotel_bookings">
): Promise<boolean> {
  const { data, error } = await service
    .from("hotel_bookings")
    .update(patch)
    .eq("id", bookingId)
    .eq("user_id", userId)
    .eq("status", from)
    .select("id")
  if (error) throw error
  return (data ?? []).length === 1
}

export function bookedPatch(record: BookingRecord): TablesUpdate<"hotel_bookings"> {
  return {
    status: "booked",
    booking_id: record.bookingId,
    confirmation_code: record.hotelConfirmationCode,
    final_total: record.total,
    refundable_until: record.cancellation.freeUntil,
    cancellation_policy: record.cancellation as unknown as Json,
  }
}

/** A live booking in sandbox mode would mean the key check failed somewhere. Never silent. */
/**
 * The provider marks every booking `sandbox: true|false`. A mismatch with our
 * mode is reported loudly in either direction: a real booking made in test mode
 * (someone may be charged), or a test booking made in live mode (someone thinks
 * they have a room and doesn't).
 */
export async function warnIfModeMismatch(cfg: EnabledBookingConfig, record: BookingRecord, row: BookingRow) {
  if (record.sandbox === null) return
  if (cfg.mode === "sandbox" && record.sandbox === false) {
    await reportBookingError(new Error("LiteAPI returned a NON-sandbox booking in sandbox mode"), "not-sandbox", {
      row: { ...row, booking_id: record.bookingId },
    })
  } else if (cfg.mode === "live" && record.sandbox === true) {
    await reportBookingError(new Error("LiteAPI returned a SANDBOX booking in live mode"), "not-sandbox", {
      row: { ...row, booking_id: record.bookingId },
      qualifier: "live",
    })
  }
}

/**
 * Carries a confirmed booking into its trip. `supabase` writes the stay and the
 * expense: the traveller's own client from an action, the service client from
 * the job. Never throws: the booking is real either way.
 */
export async function syncBookedToTrip(
  clients: { supabase: Client; service: Client },
  userId: string,
  bookingId: string,
  row?: BookingRow | null
): Promise<boolean> {
  try {
    const result = await applyBookedStay({ ...clients, userId }, bookingId)
    if (!result.ok) {
      await reportBookingError(new Error(`Booked stay not fully applied: ${result.failed.join(", ")}`), "apply-booked", {
        row,
      })
    }
    return result.ok
  } catch (error) {
    await reportBookingError(error, "apply-booked", { row })
    return false
  }
}

export type SettleOutcome =
  | { kind: "booked" }
  | { kind: "failed" }
  /** The provider doesn't know it (yet), or couldn't be asked. Nothing changed. */
  | { kind: "unknown"; lookupFailed: boolean }
  /** Not pending any more (another request settled it first), or not ours to settle. */
  | { kind: "skipped"; status: string | null }

/**
 * Settles a booking whose outcome is unknown by asking the provider for the
 * booking made with our reference. Confirmed -> booked (and carried into the
 * trip); the provider reports it but not confirmed -> failed; not found or not
 * reachable -> left as it is. Never records a failure the provider didn't state.
 */
export async function settlePendingBooking(
  deps: {
    service: Client
    supabase: Client
    cfg: EnabledBookingConfig
    findBooking?: typeof findBookingByReference
  },
  userId: string,
  bookingId: string
): Promise<SettleOutcome> {
  const row = await loadOwnBooking(deps.service, userId, bookingId)
  if (!row) return { kind: "skipped", status: null }
  if (row.status !== "pending_confirmation" && row.status !== "booking") return { kind: "skipped", status: row.status }
  // A sandbox booking is never looked up with a live key, or the other way round.
  if (row.mode !== deps.cfg.mode) return { kind: "skipped", status: row.status }
  const from = row.status as "pending_confirmation" | "booking"

  let found: BookingRecord | null
  try {
    found = await (deps.findBooking ?? findBookingByReference)(deps.cfg, row.idempotency_key, new Date(row.created_at))
  } catch (error) {
    await reportBookingError(error, "resolve", { row })
    return { kind: "unknown", lookupFailed: true }
  }
  if (!found) return { kind: "unknown", lookupFailed: false }

  await warnIfModeMismatch(deps.cfg, found, row)
  if (from === "booking") await transition(deps.service, userId, bookingId, "booking", { status: "pending_confirmation" })
  if (found.status === "CONFIRMED") {
    if (await transition(deps.service, userId, bookingId, "pending_confirmation", bookedPatch(found))) {
      await syncBookedToTrip({ supabase: deps.supabase, service: deps.service }, userId, bookingId, row)
      return { kind: "booked" }
    }
    return { kind: "skipped", status: null }
  }
  await transition(deps.service, userId, bookingId, "pending_confirmation", {
    status: "failed",
    failure_code: `status_${found.status}`.slice(0, 40),
    failure_message: "The provider reports this booking as not confirmed.",
  })
  return { kind: "failed" }
}
