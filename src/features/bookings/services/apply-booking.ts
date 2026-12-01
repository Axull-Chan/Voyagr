import type { SupabaseClient } from "@supabase/supabase-js"

import type { Database, Tables, TablesInsert } from "@/types/database.types"
import { BOOKED_STAY_SOURCE } from "@/lib/bookings/booking-guards"
import { roundMoney } from "@/lib/trips/itinerary-costs"
import { convert, getRates, type ConversionTable } from "@/services/currency-service"
import { syncItineraryCosts } from "@/features/trips/services/itinerary-cost-sync"
import { nightsBetween } from "@/features/bookings/services/booking-view"

/**
 * Connects a confirmed or cancelled hotel booking to the rest of the trip.
 *
 * On **booked**: the trip gets (or keeps) a `hotels` row for the booking, with
 * `source = 'booking'`, made primary; every other stay is demoted, not
 * deleted. The budget is re-derived (`syncItineraryCosts`), so the
 * accommodation line becomes the booked price converted to the trip's
 * currency. A pay-now booking also logs one linked expense in its own
 * currency; a pay-at-hotel booking logs none (nothing has been spent yet).
 *
 * On **cancelled**: the booked stay row is removed (the booking row keeps the
 * history), a planned stay is promoted again if nothing else is booked, the
 * linked expense becomes the cancellation fee or is removed, and the budget is
 * re-derived.
 *
 * Who writes what: `hotels` and `expenses` through the traveller's own client,
 * so RLS still decides; only the booking's `hotel_id` link goes through the
 * service-role client (users can't write `hotel_bookings` at all). Every step
 * is safe to repeat. The Supabase client has no transactions, so a step that
 * fails is reported, never thrown: the booking itself is already real, and
 * the checkout page offers "Add to trip" to run this again.
 *
 * The decisions are pure functions (exported, tested); `applyBookedStay` and
 * `applyCancelledStay` only carry them out.
 */

type Client = SupabaseClient<Database>
type BookingRow = Tables<"hotel_bookings">

// ---------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------

export interface BookedStayValues {
  values: Omit<TablesInsert<"hotels">, "trip_id">
  /** The booking was priced in another currency and converted. */
  converted: boolean
  /** No exchange rate was available, so the trip-currency cost is unknown (null). */
  conversionUnavailable: boolean
}

/** The `hotels` row a booked stay becomes. Costs are in the TRIP's currency; the exact paid total stays on the booking. */
export function bookedStayValues(
  booking: Pick<
    BookingRow,
    "hotel_name" | "address" | "lat" | "lng" | "check_in" | "check_out" | "final_total" | "currency"
  >,
  tripCurrency: string,
  rates: ConversionTable
): BookedStayValues {
  const nights = nightsBetween(booking.check_in, booking.check_out)
  const paid = booking.final_total === null ? null : Number(booking.final_total)
  const inTrip =
    paid === null || !Number.isFinite(paid) ? null : convert(paid, booking.currency, tripCurrency, rates)
  const total = inTrip === null ? null : roundMoney(inTrip, 2)
  return {
    values: {
      name: booking.hotel_name,
      address: booking.address,
      lat: booking.lat,
      lng: booking.lng,
      check_in_date: booking.check_in,
      check_out_date: booking.check_out,
      nights: nights > 0 ? nights : null,
      total_cost: total,
      price_per_night: total !== null && nights > 0 ? roundMoney(total / nights, 2) : null,
      // A booking carries no guest score; the hotel's official stars are not a rating.
      rating: null,
      amenities: [],
      image_url: null,
      booking_url: null,
      source: BOOKED_STAY_SOURCE,
      is_primary: true,
    },
    converted: booking.currency !== tripCurrency && total !== null,
    conversionUnavailable: paid !== null && total === null,
  }
}

export interface StayForPrimary {
  id: string
  source: string
  is_primary: boolean
  created_at: string
}

/**
 * Which stays change their `is_primary` flag. With anything booked, exactly the
 * booked stays are primary (several bookings = split stays, all counted). With
 * nothing booked, one planned stay is primary: the current one if there is
 * one, else the earliest real listing, else the earliest stay of any kind.
 */
export function primaryStayChanges(hotels: readonly StayForPrimary[]): { id: string; is_primary: boolean }[] {
  const booked = hotels.filter((h) => h.source === BOOKED_STAY_SOURCE)
  let want: Set<string>
  if (booked.length > 0) {
    want = new Set(booked.map((h) => h.id))
  } else {
    const current = hotels.find((h) => h.is_primary)
    const byAge = [...hotels].sort((a, b) => a.created_at.localeCompare(b.created_at))
    const pick = current ?? byAge.find((h) => h.source !== "mock") ?? byAge[0]
    want = new Set(pick ? [pick.id] : [])
  }
  return hotels.flatMap((h) => (h.is_primary === want.has(h.id) ? [] : [{ id: h.id, is_primary: want.has(h.id) }]))
}

const DESCRIPTION_MAX = 200

/**
 * The expense a booking logs, or null. Only a pay-now booking with a known
 * total logs one; it is in the booking's own currency (the Budget converts it
 * for its totals, like any other expense), dated the day it was booked.
 */
export function bookingExpenseValues(
  booking: Pick<
    BookingRow,
    "id" | "trip_id" | "payment_timing" | "final_total" | "currency" | "hotel_name" | "confirmation_code" | "booked_at"
  >,
  now: Date = new Date()
): TablesInsert<"expenses"> | null {
  if (booking.payment_timing !== "pay_now" || !booking.trip_id) return null
  const amount = booking.final_total === null ? NaN : Number(booking.final_total)
  if (!Number.isFinite(amount) || amount <= 0) return null
  const code = booking.confirmation_code ? ` (confirmation ${booking.confirmation_code})` : ""
  return {
    trip_id: booking.trip_id,
    hotel_booking_id: booking.id,
    category: "hotels",
    amount: roundMoney(amount, 2),
    currency: booking.currency,
    description: `Hotel booking: ${booking.hotel_name}${code}`.slice(0, DESCRIPTION_MAX),
    expense_date: (booking.booked_at ?? now.toISOString()).slice(0, 10),
  }
}

export type CancelledExpensePlan =
  | { kind: "delete" }
  | { kind: "update"; amount: number; description: string }
  | { kind: "keep"; description: string }

/**
 * What happens to a cancelled booking's expense. A known fee replaces the
 * amount; no fee (or a full refund) removes the expense. When the provider
 * said neither, the spend is kept and labelled, never silently removed.
 */
export function cancelledExpensePlan(input: {
  paid: number
  fee: number | null
  refund: number | null
  hotelName: string
}): CancelledExpensePlan {
  const fee =
    input.fee !== null && Number.isFinite(input.fee)
      ? input.fee
      : input.refund !== null && Number.isFinite(input.refund)
        ? input.paid - input.refund
        : null
  if (fee === null) {
    return {
      kind: "keep",
      description: `Hotel booking: ${input.hotelName} (cancelled; refund not confirmed)`.slice(0, DESCRIPTION_MAX),
    }
  }
  const rounded = roundMoney(Math.min(Math.max(fee, 0), input.paid), 2)
  if (rounded <= 0) return { kind: "delete" }
  return {
    kind: "update",
    amount: rounded,
    description: `Cancellation fee: ${input.hotelName}`.slice(0, DESCRIPTION_MAX),
  }
}

// ---------------------------------------------------------------------------
// Carrying it out
// ---------------------------------------------------------------------------

export interface ApplyDeps {
  /** The traveller's own client (RLS). */
  supabase: Client
  /** Service-role client, used only for the booking's `hotel_id` link. */
  service: Client
  userId: string
  getRates?: typeof getRates
  syncCosts?: typeof syncItineraryCosts
}

export interface ApplyResult {
  ok: boolean
  /** Each step that failed, for the error report. */
  failed: string[]
  stayId: string | null
  converted: boolean
  conversionUnavailable: boolean
}

async function loadBooking(deps: ApplyDeps, bookingId: string): Promise<BookingRow | null> {
  const { data, error } = await deps.service
    .from("hotel_bookings")
    .select("*")
    .eq("id", bookingId)
    .eq("user_id", deps.userId)
    .maybeSingle()
  if (error) throw error
  return data
}

async function setPrimaryStays(deps: ApplyDeps, tripId: string, failed: string[]) {
  const { data, error } = await deps.supabase
    .from("hotels")
    .select("id, source, is_primary, created_at")
    .eq("trip_id", tripId)
  if (error) {
    failed.push("read stays")
    return
  }
  for (const change of primaryStayChanges(data ?? [])) {
    const { error: e } = await deps.supabase.from("hotels").update({ is_primary: change.is_primary }).eq("id", change.id)
    if (e) failed.push("primary stay")
  }
}

async function syncCosts(deps: ApplyDeps, tripId: string, failed: string[]) {
  const result = await (deps.syncCosts ?? syncItineraryCosts)(deps.supabase, tripId)
  if (!result.ok) failed.push("budget sync")
}

/** Makes a confirmed booking the trip's stay, re-derives the budget and logs a pay-now expense. Idempotent. */
export async function applyBookedStay(deps: ApplyDeps, bookingId: string): Promise<ApplyResult> {
  const failed: string[] = []
  const booking = await loadBooking(deps, bookingId)
  if (!booking || booking.status !== "booked" || !booking.trip_id) {
    return { ok: false, failed: ["not a booked booking on a trip"], stayId: null, converted: false, conversionUnavailable: false }
  }
  const tripId = booking.trip_id

  const { data: trip, error: tripError } = await deps.supabase
    .from("trips")
    .select("currency")
    .eq("id", tripId)
    .maybeSingle()
  if (tripError || !trip) {
    return { ok: false, failed: ["read trip"], stayId: null, converted: false, conversionUnavailable: false }
  }

  const rates =
    booking.currency === trip.currency
      ? { base: trip.currency, rates: {}, asOf: "" }
      : (await (deps.getRates ?? getRates)(booking.currency, [trip.currency])).data
  const stay = bookedStayValues(booking, trip.currency, rates)

  // The stay row: update the one already linked, else insert and link it.
  let stayId = booking.hotel_id
  if (stayId) {
    const { error } = await deps.supabase.from("hotels").update(stay.values).eq("id", stayId).eq("trip_id", tripId)
    if (error) failed.push("update stay")
  } else {
    const { data: inserted, error } = await deps.supabase
      .from("hotels")
      .insert({ ...stay.values, trip_id: tripId })
      .select("id")
      .single()
    if (error || !inserted) {
      failed.push("insert stay")
    } else {
      // Compare-and-set on an empty link, so two runs can't both attach a stay.
      const { data: linked, error: linkError } = await deps.service
        .from("hotel_bookings")
        .update({ hotel_id: inserted.id })
        .eq("id", booking.id)
        .eq("user_id", deps.userId)
        .is("hotel_id", null)
        .select("id")
      if (linkError || (linked ?? []).length !== 1) {
        // Undo, so a stay without a link can't linger as an untracked "booked" row.
        await deps.supabase.from("hotels").delete().eq("id", inserted.id)
        failed.push("link stay")
      } else {
        stayId = inserted.id
      }
    }
  }

  await setPrimaryStays(deps, tripId, failed)

  // The expense, once per booking (the unique index on hotel_booking_id backs this up).
  const expense = bookingExpenseValues(booking)
  if (expense) {
    const { data: existing, error } = await deps.supabase
      .from("expenses")
      .select("id")
      .eq("hotel_booking_id", booking.id)
      .maybeSingle()
    if (error) failed.push("read expense")
    else if (!existing) {
      const { error: insertError } = await deps.supabase.from("expenses").insert(expense)
      // 23505: another run logged it first; that is the outcome we wanted.
      if (insertError && insertError.code !== "23505") failed.push("log expense")
    }
  }

  await syncCosts(deps, tripId, failed)
  return {
    ok: failed.length === 0,
    failed,
    stayId,
    converted: stay.converted,
    conversionUnavailable: stay.conversionUnavailable,
  }
}

/** Takes a cancelled booking back off the trip: stay removed, plan stay re-promoted, expense settled, budget re-derived. Idempotent. */
export async function applyCancelledStay(
  deps: ApplyDeps,
  bookingId: string,
  cancellation: { fee: number | null; refund: number | null }
): Promise<ApplyResult> {
  const failed: string[] = []
  const booking = await loadBooking(deps, bookingId)
  if (!booking || booking.status !== "cancelled" || !booking.trip_id) {
    return { ok: false, failed: ["not a cancelled booking on a trip"], stayId: null, converted: false, conversionUnavailable: false }
  }
  const tripId = booking.trip_id

  if (booking.hotel_id) {
    // Only ever the booking's own stay row; `source` guards against removing a planned stay.
    const { error } = await deps.supabase
      .from("hotels")
      .delete()
      .eq("id", booking.hotel_id)
      .eq("trip_id", tripId)
      .eq("source", BOOKED_STAY_SOURCE)
    if (error) failed.push("remove stay")
  }

  await setPrimaryStays(deps, tripId, failed)

  const { data: expense, error: readError } = await deps.supabase
    .from("expenses")
    .select("id")
    .eq("hotel_booking_id", booking.id)
    .maybeSingle()
  if (readError) failed.push("read expense")
  else if (expense) {
    const plan = cancelledExpensePlan({
      paid: Number(booking.final_total ?? 0),
      fee: cancellation.fee,
      refund: cancellation.refund,
      hotelName: booking.hotel_name,
    })
    const { error } =
      plan.kind === "delete"
        ? await deps.supabase.from("expenses").delete().eq("id", expense.id)
        : plan.kind === "update"
          ? await deps.supabase.from("expenses").update({ amount: plan.amount, description: plan.description }).eq("id", expense.id)
          : await deps.supabase.from("expenses").update({ description: plan.description }).eq("id", expense.id)
    if (error) failed.push("settle expense")
  }

  await syncCosts(deps, tripId, failed)
  return { ok: failed.length === 0, failed, stayId: null, converted: false, conversionUnavailable: false }
}
