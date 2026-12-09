import type { BookingConfig, BookingMode } from "@/lib/config/providers"

/**
 * Which booking steps may run under the current configuration. Pure, so the
 * rules are tested once rather than re-derived in every action.
 *
 *  - **New bookings** (search, choose a room, price check, pay) need booking
 *    enabled AND accepting new bookings: the kill switch (`BOOKING_ENABLED=off`)
 *    and a missing payment form key both stop them.
 *  - **Bookings already under way** (finish a payment the traveller already made,
 *    check an unknown outcome, cancel, add to trip, download a receipt) only
 *    need booking enabled. Stopping those would strand money or a room.
 *  - **Cross-mode:** a row is only ever acted on with a key of its own mode. A
 *    Vercel preview (always sandbox) shares production's database and must never
 *    touch a live booking; production after go-live must never send a test
 *    booking to the live provider. The one exception is removing a leftover
 *    *test* booking in live mode, which is done locally (see `cancelPlan`).
 */

export const BOOKING_DISABLED = "Hotel booking isn't available right now."

export type AccessDecision = { ok: true } | { ok: false; error: string }

const deny = (error: string): AccessDecision => ({ ok: false, error })
const ALLOW: AccessDecision = { ok: true }

export function canStartNewBooking(cfg: BookingConfig): AccessDecision {
  if (!cfg.enabled) return deny(BOOKING_DISABLED)
  if (!cfg.acceptingNew) return deny(cfg.pausedReason ?? BOOKING_DISABLED)
  return ALLOW
}

export function canContinueBooking(cfg: BookingConfig): AccessDecision {
  return cfg.enabled ? ALLOW : deny(BOOKING_DISABLED)
}

export const CROSS_MODE_MESSAGES = {
  /** A test booking seen while live: it was never real. */
  testRowInLive: "This was a test booking made before real bookings were switched on. Nothing was charged. Please search again.",
  /** A real booking seen from a test deployment. */
  liveRowInSandbox: "This booking can only be managed on the live Voyagr site.",
} as const

/** Whether a row of `rowMode` may be acted on (with the provider) under `cfg`. */
export function sameModeOrError(rowMode: string, cfg: { mode: BookingMode }): AccessDecision {
  if (rowMode === cfg.mode) return ALLOW
  return deny(rowMode === "sandbox" ? CROSS_MODE_MESSAGES.testRowInLive : CROSS_MODE_MESSAGES.liveRowInSandbox)
}

/**
 * How to cancel a booked row. Same mode: ask the provider. A test booking while
 * live: it was never a real reservation and the live key can't reach the test
 * provider, so it is closed locally (no fee, nothing to refund) — otherwise a
 * leftover test booking would block deleting its trip forever. A live booking
 * from a test deployment: refused.
 */
export function cancelPlan(rowMode: string, cfg: { mode: BookingMode }): "provider" | "local-test" | "refuse" {
  if (rowMode === cfg.mode) return "provider"
  if (rowMode === "sandbox" && cfg.mode === "live") return "local-test"
  return "refuse"
}

/** A booking that is a test booking, from its stored mode. Anything else is treated as real. */
export function isTestBooking(mode: string | null | undefined): boolean {
  return mode === "sandbox"
}

/**
 * Whether a booking's receipt (the provider's invoice) can be downloaded here:
 * it was confirmed (and may since have been cancelled), the provider gave it an
 * id, and this deployment runs in its mode (a test invoice can't be fetched
 * with a live key, or the other way round).
 */
export function invoiceAccess(
  row: { status: string; booking_id: string | null; mode: string },
  cfg: BookingConfig
): AccessDecision {
  const on = canContinueBooking(cfg)
  if (!on.ok || !cfg.enabled) return on
  if ((row.status !== "booked" && row.status !== "cancelled") || !row.booking_id) {
    return deny("A receipt is available once the booking is confirmed.")
  }
  return sameModeOrError(row.mode, cfg)
}

/** `voyagr-receipt-<confirmation>.pdf`, whitelisted so a provider value can't shape the header. */
export function invoiceFilename(confirmationCode: string | null): string {
  const code = (confirmationCode ?? "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 40)
  return code ? `voyagr-receipt-${code}.pdf` : "voyagr-receipt.pdf"
}
