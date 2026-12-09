import { describe, expect, it } from "vitest"

import {
  ESCALATE_AFTER_HOURS,
  LIVE_ESCALATE_AFTER_HOURS,
  escalateAfterHours,
  GUEST_DETAILS_RETENTION_DAYS,
  isStuckBooking,
  needsStayRepair,
  recheckDelayMinutes,
  recheckDue,
  retentionEndsAt,
  retentionExpired,
  shouldEscalate,
} from "@/lib/bookings/booking-maintenance"
import { authorizeCronRequest } from "@/lib/bookings/cron-auth"
import { unconfirmedNotice } from "@/features/bookings/services/booking-view"

const NOW = new Date("2026-12-01T12:00:00Z")
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString()

const pending = (over: Partial<Parameters<typeof recheckDue>[0]> = {}) => ({
  status: "pending_confirmation",
  created_at: ago(60),
  updated_at: ago(30),
  recheck_attempts: 0,
  last_rechecked_at: null,
  ...over,
})

describe("re-checking unknown outcomes", () => {
  it("backs off 10, 20, 40, 80, 160 minutes, then every 6 hours", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 12].map(recheckDelayMinutes)).toEqual([0, 10, 20, 40, 80, 160, 320, 360])
  })

  it("checks a pending booking at once, then only when its backoff has passed", () => {
    expect(recheckDue(pending(), NOW)).toBe(true)
    expect(recheckDue(pending({ recheck_attempts: 3, last_rechecked_at: ago(39) }), NOW)).toBe(false)
    expect(recheckDue(pending({ recheck_attempts: 3, last_rechecked_at: ago(40) }), NOW)).toBe(true)
  })

  it("treats a booking request as dead only after 5 quiet minutes", () => {
    expect(isStuckBooking({ status: "booking", updated_at: ago(4) }, NOW)).toBe(false)
    expect(isStuckBooking({ status: "booking", updated_at: ago(5) }, NOW)).toBe(true)
    expect(recheckDue(pending({ status: "booking", updated_at: ago(4) }), NOW)).toBe(false)
    expect(recheckDue(pending({ status: "booking", updated_at: ago(6) }), NOW)).toBe(true)
  })

  it("never re-checks a settled booking", () => {
    for (const status of ["booked", "failed", "cancelled", "room_selected", "prebooked"]) {
      expect(recheckDue(pending({ status }), NOW)).toBe(false)
    }
  })

  it("escalates a test booking once, after 72 hours unknown", () => {
    const old = { status: "pending_confirmation", mode: "sandbox", created_at: ago(ESCALATE_AFTER_HOURS * 60), escalated_at: null }
    expect(shouldEscalate(old, NOW)).toBe(true)
    expect(shouldEscalate({ ...old, created_at: ago(ESCALATE_AFTER_HOURS * 60 - 1) }, NOW)).toBe(false)
    expect(shouldEscalate({ ...old, escalated_at: ago(10) }, NOW)).toBe(false)
    expect(shouldEscalate({ ...old, status: "booked" }, NOW)).toBe(false)
  })

  it("escalates a live booking after 1 hour, since a real card was charged", () => {
    expect([escalateAfterHours("sandbox"), escalateAfterHours("live")]).toEqual([72, 1])
    // Anything that isn't plainly a test booking gets the short window.
    expect(escalateAfterHours("")).toBe(LIVE_ESCALATE_AFTER_HOURS)
    const live = { status: "booking", mode: "live", created_at: ago(60), escalated_at: null }
    expect(shouldEscalate(live, NOW)).toBe(true)
    expect(shouldEscalate({ ...live, created_at: ago(59) }, NOW)).toBe(false)
  })
})

describe("guest detail retention", () => {
  const row = { status: "booked", check_out: "2026-10-31", cancelled_at: null, updated_at: ago(5), pii_cleared_at: null }

  it(`keeps a booked stay's guest details ${GUEST_DETAILS_RETENTION_DAYS} days past the end of check-out day`, () => {
    expect(retentionEndsAt(row)?.toISOString()).toBe("2026-12-01T00:00:00.000Z")
    expect(retentionExpired(row, NOW)).toBe(true)
    expect(retentionExpired({ ...row, check_out: "2026-11-01" }, NOW)).toBe(false)
  })

  it("counts from cancellation for a cancelled booking, and from the failure for a failed one", () => {
    const day = 86_400_000
    expect(retentionExpired({ ...row, status: "cancelled", cancelled_at: ago(30 * 24 * 60) }, NOW)).toBe(true)
    expect(retentionExpired({ ...row, status: "cancelled", cancelled_at: ago(29 * 24 * 60) }, NOW)).toBe(false)
    expect(retentionEndsAt({ ...row, status: "failed", updated_at: NOW.toISOString() })?.getTime()).toBe(NOW.getTime() + 30 * day)
  })

  it("never clears an in-flight booking, or one already cleared", () => {
    // Even when everything about it is old: in progress means keep.
    const old = ago(400 * 24 * 60)
    for (const status of ["room_selected", "prebooked", "booking", "pending_confirmation"]) {
      expect(retentionExpired({ ...row, status, check_out: "2020-01-01", cancelled_at: old, updated_at: old }, NOW)).toBe(false)
    }
    expect(retentionExpired({ ...row, pii_cleared_at: ago(1) }, NOW)).toBe(false)
  })
})

describe("stay repair", () => {
  const row = { status: "booked", trip_id: "t1", hotel_id: null, check_out: "2026-12-05" }
  it("only re-adds an active booked stay that has a trip and no linked stay", () => {
    expect(needsStayRepair(row, NOW)).toBe(true)
    expect(needsStayRepair({ ...row, check_out: "2026-11-30" }, NOW)).toBe(false)
    expect(needsStayRepair({ ...row, hotel_id: "h1" }, NOW)).toBe(false)
    expect(needsStayRepair({ ...row, trip_id: null }, NOW)).toBe(false)
    expect(needsStayRepair({ ...row, status: "cancelled" }, NOW)).toBe(false)
  })
})

describe("the traveller's notice for a long-unconfirmed booking", () => {
  const b = { status: "pending_confirmation", mode: "sandbox", created_at: ago(73 * 60), hotel_name: "Casa do Rio" }
  it("appears after 72 hours, sends them to the hotel, and never calls it failed", () => {
    const notice = unconfirmedNotice(b, NOW)
    expect(notice?.short).toBe("Still unconfirmed after 3 days")
    expect(notice?.long).toContain("contact Casa do Rio directly")
    expect(`${notice?.short} ${notice?.long}`.toLowerCase()).not.toMatch(/fail|not booked|cancelled/)
    expect(unconfirmedNotice({ ...b, created_at: ago(71 * 60) }, NOW)).toBeNull()
    expect(unconfirmedNotice({ ...b, status: "booked" }, NOW)).toBeNull()
  })

  it("appears after an hour for a live booking", () => {
    const live = { ...b, mode: "live" }
    expect(unconfirmedNotice({ ...live, created_at: ago(60) }, NOW)?.short).toBe("Still unconfirmed after an hour")
    expect(unconfirmedNotice({ ...live, created_at: ago(59) }, NOW)).toBeNull()
  })
})

describe("cron authorisation", () => {
  const secret = "s".repeat(40)
  it("accepts only the exact bearer secret", () => {
    expect(authorizeCronRequest(`Bearer ${secret}`, secret)).toEqual({ ok: true })
    expect(authorizeCronRequest(`Bearer ${secret}x`, secret)).toEqual({ ok: false, status: 401 })
    expect(authorizeCronRequest(secret, secret)).toEqual({ ok: false, status: 401 })
    expect(authorizeCronRequest(null, secret)).toEqual({ ok: false, status: 401 })
  })

  it("fails closed when the secret is missing or too short", () => {
    expect(authorizeCronRequest("Bearer anything", undefined)).toEqual({ ok: false, status: 503 })
    expect(authorizeCronRequest("Bearer short", "short")).toEqual({ ok: false, status: 503 })
  })
})
