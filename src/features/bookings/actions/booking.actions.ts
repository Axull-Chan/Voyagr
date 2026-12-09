"use server"

import { revalidatePath } from "next/cache"

import { createClient } from "@/lib/supabase/server"
import { createServiceClient } from "@/lib/supabase/service"
import { bookingConfig } from "@/lib/config/providers"
import {
  book,
  cancelBooking,
  prebook,
  searchRates,
  type EnabledBookingConfig,
  type HotelResult,
} from "@/integrations/liteapi/client"
import {
  bookBlockedReason,
  prebookPriceDecision,
  type BookingStatus,
  type PrebookPriceDecision,
} from "@/lib/bookings/booking-state"
import {
  BOOK_BLOCK_MESSAGES,
  classifyBookFailure,
  prebookFailureMessage,
} from "@/features/bookings/services/book-outcome"
import {
  bookingIdSchema,
  guestDetailsSchema,
  searchHotelsSchema,
  selectRoomSchema,
  type GuestDetailsInput,
  type SearchHotelsInput,
  type SelectRoomInput,
} from "@/features/bookings/schemas/booking.schemas"
import {
  BOOKING_DISABLED,
  CROSS_MODE_MESSAGES,
  canContinueBooking,
  canStartNewBooking,
  cancelPlan,
  sameModeOrError,
} from "@/lib/bookings/booking-access"
import { consumeBookingRate, type BookingRateKind } from "@/lib/bookings/booking-rate"
import { applyCancelledStay } from "@/features/bookings/services/apply-booking"
import * as lifecycle from "@/features/bookings/services/booking-lifecycle"
import { reportBookingError } from "@/features/bookings/services/report-booking"
import type { Json, Tables, TablesUpdate } from "@/types/database.types"

/**
 * Hotel booking server actions.
 *
 * Checkout (Phase 6): price check (prebook, which also opens the payment and
 * stores its transaction id) -> accept a changed price -> save the lead guest ->
 * the traveller pays in the Stripe form in their browser -> complete (book with
 * that transaction). The Stripe client secret is returned to the paying
 * browser only and never stored or logged.
 *
 * Which steps run under which configuration is decided in `booking-access.ts`:
 * new bookings need booking enabled and accepting new ones (kill switch,
 * payment form configured); anything already under way only needs booking
 * enabled; a row is only ever sent to the provider in its own mode.
 *
 * Who may do what: the traveller is identified from their own session, and
 * every booking read or write is scoped to that user id — never to an id from
 * the request. Reads of the trip go through the user's own client (RLS); all
 * `hotel_bookings` writes go through the service-role client, because that
 * table has no write policy for users at all. The table's triggers enforce the
 * state machine on every write, so a bug here can't skip a step.
 *
 * Every status change is a compare-and-set (`.eq("status", from)`), so two
 * requests racing for the same booking can't both win: the second one updates
 * nothing and is told so.
 *
 * Once a booking is confirmed or cancelled, `apply-booking.ts` carries that
 * into the trip (stay, budget, expense). That step never decides the booking's
 * own outcome: a booking that went through is booked even if updating the
 * trip afterwards fails, which is reported and can be retried ("Add to trip").
 */

type BookingRow = Tables<"hotel_bookings">
type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string }

async function requireUser() {
  const supabase = await createClient()
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser()
  return { supabase, user: error ? null : user }
}

type Gate<T> = { ok: true; cfg: T } | { ok: false; error: string }

/** Booking on and accepting new bookings (kill switch off, payment form configured). */
function newBookingConfig(): Gate<EnabledBookingConfig> {
  const cfg = bookingConfig()
  const access = canStartNewBooking(cfg)
  return access.ok && cfg.enabled ? { ok: true, cfg } : { ok: false, error: access.ok ? BOOKING_DISABLED : access.error }
}

/** Booking on: enough to finish, check or cancel something already under way. */
function continuingConfig(): Gate<EnabledBookingConfig> {
  const cfg = bookingConfig()
  const access = canContinueBooking(cfg)
  return access.ok && cfg.enabled ? { ok: true, cfg } : { ok: false, error: access.ok ? BOOKING_DISABLED : access.error }
}

/**
 * Spends one search or price-check slot. Over the limit -> the traveller's
 * message. The limiter itself failing is reported and the request goes ahead.
 */
async function rateLimited(supabase: Awaited<ReturnType<typeof createClient>>, kind: BookingRateKind): Promise<string | null> {
  const decision = await consumeBookingRate(supabase, kind)
  if (!decision.allowed) return decision.message
  if ("failedOpen" in decision) await reportBookingError(decision.error, "rate-limit", { qualifier: kind })
  return null
}

// Thin bindings of the shared, session-free lifecycle helpers to the
// service-role client (see booking-lifecycle.ts).
const loadOwnBooking = (userId: string, bookingId: string) => lifecycle.loadOwnBooking(createServiceClient(), userId, bookingId)

const transition = (userId: string, bookingId: string, from: BookingStatus, patch: TablesUpdate<"hotel_bookings">) =>
  lifecycle.transition(createServiceClient(), userId, bookingId, from, patch)

function revalidateTrip(tripId: string | null) {
  if (tripId) revalidatePath(`/trips/${tripId}`)
}

/** Carries a confirmed booking into its trip, with the traveller's own client. Never throws. */
async function syncBookedToTrip(userId: string, bookingId: string, row?: BookingRow | null): Promise<boolean> {
  return lifecycle.syncBookedToTrip({ supabase: await createClient(), service: createServiceClient() }, userId, bookingId, row)
}

// ---------------------------------------------------------------------------
// Search (nothing is stored: "searching" is page state only)
// ---------------------------------------------------------------------------

/** Where to search: the trip's first located stay, else its first located activity. */
async function tripCentre(supabase: Awaited<ReturnType<typeof createClient>>, tripId: string) {
  const [hotels, days] = await Promise.all([
    supabase.from("hotels").select("lat, lng").eq("trip_id", tripId).not("lat", "is", null).limit(1),
    supabase.from("trip_days").select("activities(lat, lng)").eq("trip_id", tripId).order("day_number"),
  ])
  const hotel = hotels.data?.[0]
  if (hotel?.lat != null && hotel.lng != null) return { lat: hotel.lat, lng: hotel.lng }
  for (const day of (days.data ?? []) as unknown as { activities: { lat: number | null; lng: number | null }[] }[]) {
    const a = day.activities?.find((x) => x.lat != null && x.lng != null)
    if (a) return { lat: a.lat as number, lng: a.lng as number }
  }
  return null
}

export async function searchHotelsAction(input: SearchHotelsInput): Promise<Result<{ hotels: HotelResult[]; currency: string }>> {
  const parsed = searchHotelsSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the search details." }
  const gate = newBookingConfig()
  if (!gate.ok) return gate
  const cfg = gate.cfg
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, error: "You need to be signed in to search for hotels." }

  const { tripId, stay, guestNationality } = parsed.data
  const { data: trip } = await supabase.from("trips").select("currency").eq("id", tripId).maybeSingle()
  if (!trip) return { ok: false, error: "That trip couldn't be found." }
  const centre = await tripCentre(supabase, tripId)
  if (!centre) return { ok: false, error: "This trip has no places on the map yet, so there's nowhere to search around." }
  const limited = await rateLimited(supabase, "search")
  if (limited) return { ok: false, error: limited }

  try {
    const hotels = await searchRates(cfg, {
      latitude: centre.lat,
      longitude: centre.lng,
      radius: 5000,
      checkin: stay.checkIn,
      checkout: stay.checkOut,
      adults: stay.adults,
      childrenAges: stay.childrenAges,
      currency: trip.currency,
      guestNationality,
    })
    return { ok: true, hotels, currency: trip.currency }
  } catch (error) {
    await reportBookingError(error, "search")
    return { ok: false, error: "We couldn't search for hotels right now. Please try again." }
  }
}

// ---------------------------------------------------------------------------
// Choose a room -> row at room_selected
// ---------------------------------------------------------------------------

export async function selectRoomAction(input: SelectRoomInput): Promise<Result<{ bookingId: string }>> {
  const parsed = selectRoomSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the room details." }
  const gate = newBookingConfig()
  if (!gate.ok) return gate
  const cfg = gate.cfg
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, error: "You need to be signed in to book a hotel." }

  const v = parsed.data
  // Through the user's own client: RLS proves the trip is theirs.
  const { data: trip } = await supabase.from("trips").select("id").eq("id", v.tripId).maybeSingle()
  if (!trip) return { ok: false, error: "That trip couldn't be found." }

  const { data, error } = await createServiceClient()
    .from("hotel_bookings")
    .insert({
      user_id: user.id,
      trip_id: v.tripId,
      mode: cfg.mode,
      provider: "liteapi",
      provider_hotel_id: v.hotel.providerHotelId,
      hotel_name: v.hotel.name,
      address: v.hotel.address,
      lat: v.hotel.lat,
      lng: v.hotel.lng,
      room_name: v.roomName,
      board_type: v.boardType,
      check_in: v.stay.checkIn,
      check_out: v.stay.checkOut,
      adults: v.stay.adults,
      children: v.stay.childrenAges.length,
      currency: v.currency,
      quoted_total: v.quotedTotal,
      rate_id: v.offerId,
      refundable_until: v.cancellation.freeUntil,
      cancellation_policy: v.cancellation as unknown as Json,
    })
    .select("id")
    .single()
  if (error || !data) {
    await reportBookingError(error, "select", { alsoRedact: [v.offerId, v.hotel.providerHotelId] })
    return { ok: false, error: "We couldn't hold that choice. Please try again." }
  }
  return { ok: true, bookingId: data.id }
}

// ---------------------------------------------------------------------------
// Prebook -> prebooked (re-checks the live price and opens the payment)
// ---------------------------------------------------------------------------

export type PrebookRoomResult = Result<{
  price: PrebookPriceDecision
  total: number
  currency: string
  cancellationChanged: boolean
  boardChanged: boolean
  /** The Stripe client secret for this price check. For the paying browser only: never stored, never logged. */
  clientSecret: string
}>

export async function prebookRoomAction(bookingId: string): Promise<PrebookRoomResult> {
  if (!bookingIdSchema.safeParse(bookingId).success) return { ok: false, error: "That booking couldn't be found." }
  const gate = newBookingConfig()
  if (!gate.ok) return gate
  const cfg = gate.cfg
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, error: "You need to be signed in to book a hotel." }

  try {
    let row = await loadOwnBooking(user.id, bookingId)
    if (!row) return { ok: false, error: "That booking couldn't be found." }
    const mode = sameModeOrError(row.mode, cfg)
    if (!mode.ok) return mode
    if (row.status !== "room_selected" && row.status !== "prebooked") {
      return { ok: false, error: "This booking can't be checked again. Please choose the room again." }
    }
    const limited = await rateLimited(supabase, "prebook")
    if (limited) return { ok: false, error: limited }

    // A fresh check of an already-prebooked room starts over from room_selected:
    // a new prebook means a new payment, and the old one is never paid.
    if (row.status === "prebooked") {
      await transition(user.id, bookingId, "prebooked", { status: "room_selected", price_change_accepted_at: null })
      row = await loadOwnBooking(user.id, bookingId)
    }
    if (!row || row.status !== "room_selected" || !row.rate_id) {
      return { ok: false, error: "This booking can't be checked again. Please choose the room again." }
    }

    let result
    try {
      result = await prebook(cfg, row.rate_id)
    } catch (error) {
      const failure = prebookFailureMessage(error)
      if (!failure.retryable) {
        await transition(user.id, bookingId, "room_selected", {
          status: "failed",
          failure_code: "prebook_unavailable",
          failure_message: failure.message,
        })
      }
      await reportBookingError(error, "prebook", { row })
      return { ok: false, error: failure.message }
    }

    if (result.currency !== row.currency) {
      await transition(user.id, bookingId, "room_selected", {
        status: "failed",
        failure_code: "currency_mismatch",
        failure_message: `Priced in ${result.currency}, not ${row.currency}.`,
      })
      return { ok: false, error: "The hotel quoted a different currency. Please search again." }
    }

    // The provider is explicit that the (prebookId, transactionId) pair can't be
    // fetched again, so both are stored in the same write, before the browser
    // ever sees the payment form.
    const moved = await transition(user.id, bookingId, "room_selected", {
      status: "prebooked",
      prebook_id: result.prebookId,
      payment_transaction_id: result.payment.transactionId,
      prebook_total: result.total,
      price_change_accepted_at: null,
      room_name: result.roomName ?? row.room_name,
      refundable_until: result.cancellation.freeUntil,
      cancellation_policy: result.cancellation as unknown as Json,
    })
    if (!moved) return { ok: false, error: "This booking changed in another window. Refresh and try again." }

    return {
      ok: true,
      price: prebookPriceDecision(Number(row.quoted_total), result.total),
      total: result.total,
      currency: result.currency,
      cancellationChanged: result.cancellationChanged,
      boardChanged: result.boardChanged,
      clientSecret: result.payment.secretKey,
    }
  } catch (error) {
    await reportBookingError(error, "prebook", { severity: "error", qualifier: "internal" })
    return { ok: false, error: "We couldn't check that room. Please try again." }
  }
}

export async function acceptPriceChangeAction(bookingId: string): Promise<Result> {
  if (!bookingIdSchema.safeParse(bookingId).success) return { ok: false, error: "That booking couldn't be found." }
  const gate = newBookingConfig()
  if (!gate.ok) return gate
  const { user } = await requireUser()
  if (!user) return { ok: false, error: "You need to be signed in." }
  try {
    const row = await loadOwnBooking(user.id, bookingId)
    if (!row) return { ok: false, error: "That booking couldn't be found." }
    const mode = sameModeOrError(row.mode, gate.cfg)
    if (!mode.ok) return mode
    const ok = await transition(user.id, bookingId, "prebooked", { price_change_accepted_at: new Date().toISOString() })
    return ok ? { ok: true } : { ok: false, error: "This price check is no longer current. Check the room again." }
  } catch (error) {
    await reportBookingError(error, "accept-price")
    return { ok: false, error: "We couldn't save that. Please try again." }
  }
}

// ---------------------------------------------------------------------------
// Lead guest (saved before paying, so the return page can finish the booking)
// ---------------------------------------------------------------------------

export async function saveGuestDetailsAction(input: GuestDetailsInput): Promise<Result> {
  const parsed = guestDetailsSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the guest details." }
  const gate = newBookingConfig()
  if (!gate.ok) return gate
  const { user } = await requireUser()
  if (!user) return { ok: false, error: "You need to be signed in to book a hotel." }
  const { bookingId, guest } = parsed.data
  try {
    const row = await loadOwnBooking(user.id, bookingId)
    if (!row) return { ok: false, error: "That booking couldn't be found." }
    const mode = sameModeOrError(row.mode, gate.cfg)
    if (!mode.ok) return mode
    const blocked = blockedReason(row)
    if (blocked) return { ok: false, error: blocked }
    const saved = await transition(user.id, bookingId, "prebooked", {
      guest_first_name: guest.firstName,
      guest_last_name: guest.lastName,
      guest_email: guest.email,
    })
    return saved ? { ok: true } : { ok: false, error: "This price check is no longer current. Check the room again." }
  } catch (error) {
    await reportBookingError(error, "save-guest", { alsoRedact: [guest.firstName, guest.lastName, guest.email] })
    return { ok: false, error: "We couldn't save the guest details. Please try again." }
  }
}

function blockedReason(row: BookingRow): string | null {
  const blocked = bookBlockedReason(
    {
      status: row.status as BookingStatus,
      quotedTotal: Number(row.quoted_total),
      prebookTotal: row.prebook_total === null ? null : Number(row.prebook_total),
      prebookExpiresAt: row.prebook_expires_at,
      priceChangeAcceptedAt: row.price_change_accepted_at,
    },
    new Date()
  )
  return blocked ? BOOK_BLOCK_MESSAGES[blocked] : null
}

// ---------------------------------------------------------------------------
// Complete: after the traveller paid -> booking -> booked | pending_confirmation | failed | room_selected
// ---------------------------------------------------------------------------

export type BookRoomResult = Result<{ status: BookingStatus; message: string }>

const PAYMENT_NOT_COMPLETED_MESSAGE = "Your payment didn't go through, so nothing was booked or charged. Please try again."

/**
 * Books a room the traveller has paid for in the Stripe form. Called from the
 * page the bank returns them to (or straight after the form when no redirect
 * was needed). Deliberately NOT stopped by the kill switch: the payment has
 * already been authorised, and refusing here would leave a hold on their card
 * with no booking. A second call (a reload, a double redirect) finds the row
 * no longer `prebooked` and changes nothing.
 */
export async function completeBookingAction(bookingId: string): Promise<BookRoomResult> {
  if (!bookingIdSchema.safeParse(bookingId).success) return { ok: false, error: "That booking couldn't be found." }
  const gate = continuingConfig()
  if (!gate.ok) return gate
  const cfg = gate.cfg
  const { user } = await requireUser()
  if (!user) return { ok: false, error: "You need to be signed in to book a hotel." }

  let row: BookingRow | null
  try {
    row = await loadOwnBooking(user.id, bookingId)
  } catch (error) {
    await reportBookingError(error, "book", { severity: "error", qualifier: "read" })
    return { ok: false, error: "We couldn't start the booking. Please try again." }
  }
  if (!row) return { ok: false, error: "That booking couldn't be found." }
  const mode = sameModeOrError(row.mode, cfg)
  if (!mode.ok) return mode
  if (row.status !== "prebooked") {
    // Already on its way (another tab, a reload): report where it is.
    return { ok: true, status: row.status as BookingStatus, message: row.status === "booked" ? "Booked." : STILL_CONFIRMING }
  }
  const blocked = blockedReason(row)
  if (blocked) return { ok: false, error: blocked }
  if (!row.prebook_id || !row.payment_transaction_id) {
    return { ok: false, error: "This checkout has no payment attached. Check the room's price again." }
  }
  if (!row.guest_first_name || !row.guest_last_name || !row.guest_email) {
    return { ok: false, error: "Add the lead guest's details first." }
  }
  const holder = { firstName: row.guest_first_name, lastName: row.guest_last_name, email: row.guest_email }

  // The compare-and-set that makes a double call harmless: only one request
  // moves prebooked -> booking; the other updates nothing and stops here.
  const claimed = await transition(user.id, bookingId, "prebooked", { status: "booking" }).catch(() => false)
  if (!claimed) return { ok: false, error: "This booking is already being processed." }

  try {
    const record = await book(cfg, {
      prebookId: row.prebook_id,
      transactionId: row.payment_transaction_id,
      clientReference: row.idempotency_key,
      holder,
    })
    await lifecycle.warnIfModeMismatch(cfg, record, row)
    if (record.status !== "CONFIRMED") {
      await transition(user.id, bookingId, "booking", {
        status: "failed",
        failure_code: `status_${record.status}`.slice(0, 40),
        failure_message: "The hotel didn't confirm the booking.",
      })
      revalidateTrip(row.trip_id)
      return { ok: true, status: "failed", message: "The hotel didn't confirm the booking. Nothing was booked." }
    }
    if (await transition(user.id, bookingId, "booking", lifecycle.bookedPatch(record))) {
      await syncBookedToTrip(user.id, bookingId, row)
    }
    revalidateTrip(row.trip_id)
    return { ok: true, status: "booked", message: "Booked." }
  } catch (error) {
    const failure = classifyBookFailure(error)
    await reportBookingError(error, "book", { row, qualifier: failure.outcome.kind })

    if (failure.outcome.kind === "payment_not_completed") {
      // Nothing charged, nothing booked: back to the room, to check and pay again.
      await transition(user.id, bookingId, "booking", { status: "room_selected", price_change_accepted_at: null })
      revalidateTrip(row.trip_id)
      return { ok: true, status: "room_selected", message: PAYMENT_NOT_COMPLETED_MESSAGE }
    }
    if (failure.outcome.kind === "declined") {
      await transition(user.id, bookingId, "booking", {
        status: "failed",
        failure_code: failure.code,
        failure_message: failure.message,
      })
      revalidateTrip(row.trip_id)
      return { ok: true, status: "failed", message: failure.message }
    }

    // Duplicate (our reference was already used) or unknown: the booking may
    // exist. Look it up before saying anything about it.
    await transition(user.id, bookingId, "booking", { status: "pending_confirmation" })
    const resolved = await resolveOwnPending(cfg, user.id, bookingId)
    revalidateTrip(row.trip_id)
    return resolved
  }
}

const STILL_CONFIRMING = "We're still confirming this booking with the hotel. Check back shortly."

/** Looks a pending booking up by our reference and settles it if the provider knows. */
async function resolveOwnPending(cfg: EnabledBookingConfig, userId: string, bookingId: string): Promise<BookRoomResult> {
  const outcome = await lifecycle.settlePendingBooking(
    { service: createServiceClient(), supabase: await createClient(), cfg },
    userId,
    bookingId
  )
  const row = await loadOwnBooking(userId, bookingId).catch(() => null)
  if (outcome.kind !== "unknown") revalidateTrip(row?.trip_id ?? null)
  switch (outcome.kind) {
    case "booked":
      return { ok: true, status: "booked", message: "Booked." }
    case "failed":
      return { ok: true, status: "failed", message: "This booking wasn't confirmed. Nothing is held." }
    case "unknown":
      return { ok: true, status: (row?.status ?? "pending_confirmation") as BookingStatus, message: STILL_CONFIRMING }
    case "skipped":
      if (!row) return { ok: false, error: "That booking couldn't be found." }
      return { ok: true, status: row.status as BookingStatus, message: row.status === "booked" ? "Booked." : "Nothing to check." }
  }
}

export async function resolvePendingBookingAction(bookingId: string): Promise<BookRoomResult> {
  if (!bookingIdSchema.safeParse(bookingId).success) return { ok: false, error: "That booking couldn't be found." }
  const gate = continuingConfig()
  if (!gate.ok) return gate
  const { user } = await requireUser()
  if (!user) return { ok: false, error: "You need to be signed in." }
  try {
    const row = await loadOwnBooking(user.id, bookingId)
    if (!row) return { ok: false, error: "That booking couldn't be found." }
    const mode = sameModeOrError(row.mode, gate.cfg)
    if (!mode.ok) return mode
    return await resolveOwnPending(gate.cfg, user.id, bookingId)
  } catch (error) {
    await reportBookingError(error, "resolve", { severity: "error", qualifier: "internal" })
    return { ok: false, error: "We couldn't check this booking. Please try again." }
  }
}

// ---------------------------------------------------------------------------
// Cancel / discard
// ---------------------------------------------------------------------------

export async function cancelBookingAction(
  bookingId: string
): Promise<Result<{ refundAmount: number | null; cancellationFee: number | null; currency: string | null }>> {
  if (!bookingIdSchema.safeParse(bookingId).success) return { ok: false, error: "That booking couldn't be found." }
  const gate = continuingConfig()
  if (!gate.ok) return gate
  const cfg = gate.cfg
  const { user } = await requireUser()
  if (!user) return { ok: false, error: "You need to be signed in." }
  try {
    const row = await loadOwnBooking(user.id, bookingId)
    if (!row || row.status !== "booked" || !row.booking_id) return { ok: false, error: "Only a confirmed booking can be cancelled." }
    const plan = cancelPlan(row.mode, cfg)
    if (plan === "refuse") return { ok: false, error: CROSS_MODE_MESSAGES.liveRowInSandbox }
    // A leftover test booking in live mode was never a real reservation, and the
    // live key can't reach the test provider: it is closed here, with no fee.
    const result =
      plan === "provider"
        ? await cancelBooking(cfg, row.booking_id)
        : { status: "CANCELLED", cancellationFee: 0, refundAmount: null, currency: row.currency }
    if (!/^CANCEL/.test(result.status)) {
      return { ok: false, error: "The hotel didn't confirm the cancellation. Please try again." }
    }
    if (await transition(user.id, bookingId, "booked", { status: "cancelled" })) {
      try {
        const applied = await applyCancelledStay(
          { supabase: await createClient(), service: createServiceClient(), userId: user.id },
          bookingId,
          { fee: result.cancellationFee, refund: result.refundAmount }
        )
        if (!applied.ok) {
          await reportBookingError(new Error(`Cancelled stay not fully applied: ${applied.failed.join(", ")}`), "apply-cancelled", {
            row,
          })
        }
      } catch (error) {
        await reportBookingError(error, "apply-cancelled", { row })
      }
    }
    revalidateTrip(row.trip_id)
    return { ok: true, refundAmount: result.refundAmount, cancellationFee: result.cancellationFee, currency: result.currency }
  } catch (error) {
    await reportBookingError(error, "cancel")
    return { ok: false, error: "We couldn't cancel the booking. Please try again." }
  }
}

/**
 * Re-runs "add this booking to the trip" for a confirmed booking whose stay
 * didn't get linked (the checkout page offers it). Safe to repeat.
 */
export async function addBookingToTripAction(bookingId: string): Promise<Result> {
  if (!bookingIdSchema.safeParse(bookingId).success) return { ok: false, error: "That booking couldn't be found." }
  const { user } = await requireUser()
  if (!user) return { ok: false, error: "You need to be signed in." }
  let row: BookingRow | null
  try {
    row = await loadOwnBooking(user.id, bookingId)
  } catch (error) {
    await reportBookingError(error, "add-to-trip", { qualifier: "read" })
    return { ok: false, error: "We couldn't add this booking to your trip. Please try again." }
  }
  if (!row || row.status !== "booked" || !row.trip_id) return { ok: false, error: "Only a confirmed booking can be added to a trip." }
  const gate = continuingConfig()
  if (!gate.ok) return gate
  const mode = sameModeOrError(row.mode, gate.cfg)
  if (!mode.ok) return mode
  const ok = await syncBookedToTrip(user.id, bookingId, row)
  revalidateTrip(row.trip_id)
  revalidatePath(`/trips/${row.trip_id}/stays/${bookingId}`)
  return ok ? { ok: true } : { ok: false, error: "We couldn't add this booking to your trip. Please try again." }
}

/** Gives up on a room that was chosen but never booked. Nothing is held, so nothing to tell the provider. */
export async function discardSelectionAction(bookingId: string): Promise<Result> {
  if (!bookingIdSchema.safeParse(bookingId).success) return { ok: false, error: "That booking couldn't be found." }
  const { user } = await requireUser()
  if (!user) return { ok: false, error: "You need to be signed in." }
  try {
    const done =
      (await transition(user.id, bookingId, "room_selected", { status: "cancelled" })) ||
      (await transition(user.id, bookingId, "prebooked", { status: "cancelled" }))
    return done ? { ok: true } : { ok: false, error: "This booking can't be discarded any more." }
  } catch (error) {
    await reportBookingError(error, "discard")
    return { ok: false, error: "We couldn't discard that. Please try again." }
  }
}
