import type { Metadata } from "next"
import { notFound } from "next/navigation"

import { bookingConfig } from "@/lib/config/providers"
import { canStartNewBooking } from "@/lib/bookings/booking-access"
import { BookingCheckout } from "@/features/bookings/components/booking-checkout"
import { SandboxNotice } from "@/features/bookings/components/sandbox-notice"
import { getCheckoutBooking } from "@/features/bookings/queries/bookings"

export const metadata: Metadata = { title: "Checkout" }

/** Prebook and book can each take up to ~2 minutes (provider docs); see CLAUDE.md. */
export const maxDuration = 150

export default async function BookingCheckoutPage({ params }: { params: Promise<{ id: string; bookingId: string }> }) {
  const { id, bookingId } = await params
  // Row-level security: someone else's booking reads as missing, so it 404s.
  const booking = await getCheckoutBooking(id, bookingId)
  if (!booking) notFound()

  const cfg = bookingConfig()
  const access = canStartNewBooking(cfg)
  const payment = {
    // Public by design (Stripe publishable key, the one for this mode); null when not configured.
    publishableKey: cfg.enabled && cfg.mode === booking.mode ? cfg.publishableKey : null,
    /** Why a new payment can't start now (kill switch, form not configured), or null. */
    pausedReason: access.ok ? null : access.error,
    modeMatches: cfg.enabled && cfg.mode === booking.mode,
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 pb-16">
      {cfg.enabled && cfg.mode === "sandbox" ? <SandboxNotice /> : null}
      <BookingCheckout booking={booking} payment={payment} />
    </div>
  )
}
