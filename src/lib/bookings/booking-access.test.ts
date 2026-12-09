import { describe, expect, it } from "vitest"

import type { BookingConfig } from "@/lib/config/providers"
import {
  BOOKING_DISABLED,
  CROSS_MODE_MESSAGES,
  canContinueBooking,
  canStartNewBooking,
  cancelPlan,
  invoiceAccess,
  invoiceFilename,
  isTestBooking,
  sameModeOrError,
} from "@/lib/bookings/booking-access"

const on = (over: Partial<Extract<BookingConfig, { enabled: true }>> = {}): BookingConfig => ({
  enabled: true,
  mode: "sandbox",
  apiKey: "sand_x",
  dataBase: "d",
  bookBase: "b",
  acceptingNew: true,
  pausedReason: null,
  publishableKey: "pk_test_x",
  ...over,
})
const off: BookingConfig = { enabled: false, reason: "LITEAPI_API_KEY is not set." }
const paused = on({ acceptingNew: false, pausedReason: "New hotel bookings are paused for now.", publishableKey: null })

describe("the kill switch", () => {
  it("stops new bookings, with its own reason", () => {
    expect(canStartNewBooking(on())).toEqual({ ok: true })
    expect(canStartNewBooking(paused)).toEqual({ ok: false, error: "New hotel bookings are paused for now." })
    expect(canStartNewBooking(off)).toEqual({ ok: false, error: BOOKING_DISABLED })
  })

  it("never stops a booking already under way (payment made, status checks, cancel)", () => {
    expect(canContinueBooking(paused)).toEqual({ ok: true })
    expect(canContinueBooking(off)).toEqual({ ok: false, error: BOOKING_DISABLED })
  })
})

describe("cross-mode protection", () => {
  it("acts on a row only in its own mode", () => {
    expect(sameModeOrError("sandbox", { mode: "sandbox" })).toEqual({ ok: true })
    expect(sameModeOrError("live", { mode: "live" })).toEqual({ ok: true })
    expect(sameModeOrError("sandbox", { mode: "live" })).toEqual({ ok: false, error: CROSS_MODE_MESSAGES.testRowInLive })
    expect(sameModeOrError("live", { mode: "sandbox" })).toEqual({ ok: false, error: CROSS_MODE_MESSAGES.liveRowInSandbox })
  })

  it("closes a leftover test booking locally once live, and never touches a live booking from a test deployment", () => {
    expect(cancelPlan("live", { mode: "live" })).toBe("provider")
    expect(cancelPlan("sandbox", { mode: "sandbox" })).toBe("provider")
    expect(cancelPlan("sandbox", { mode: "live" })).toBe("local-test")
    expect(cancelPlan("live", { mode: "sandbox" })).toBe("refuse")
  })

  it("treats only an explicit sandbox row as a test booking", () => {
    expect([isTestBooking("sandbox"), isTestBooking("live"), isTestBooking(null), isTestBooking("")]).toEqual([true, false, false, false])
  })
})

describe("receipts", () => {
  const booked = { status: "booked", booking_id: "B1", mode: "sandbox" }
  it("are offered for a confirmed (or since cancelled) booking in this deployment's mode", () => {
    expect(invoiceAccess(booked, on())).toEqual({ ok: true })
    expect(invoiceAccess({ ...booked, status: "cancelled" }, on())).toEqual({ ok: true })
    // The kill switch doesn't take receipts away.
    expect(invoiceAccess(booked, paused)).toEqual({ ok: true })
  })

  it("are refused before confirmation, without a provider id, across modes, or with booking off", () => {
    for (const status of ["room_selected", "prebooked", "booking", "pending_confirmation", "failed"]) {
      expect(invoiceAccess({ ...booked, status }, on()).ok, status).toBe(false)
    }
    expect(invoiceAccess({ ...booked, booking_id: null }, on()).ok).toBe(false)
    expect(invoiceAccess({ ...booked, mode: "live" }, on()).ok).toBe(false)
    expect(invoiceAccess(booked, off).ok).toBe(false)
  })

  it("names the file from a whitelisted confirmation code", () => {
    expect(invoiceFilename("2Q8XK1")).toBe("voyagr-receipt-2Q8XK1.pdf")
    expect(invoiceFilename('a"b\r\n../c')).toBe("voyagr-receipt-abc.pdf")
    expect(invoiceFilename(null)).toBe("voyagr-receipt.pdf")
    expect(invoiceFilename('"\r\n')).toBe("voyagr-receipt.pdf")
  })
})
