import { beforeEach, describe, expect, it, vi } from "vitest"

const reports: { step: string; message: string }[] = []
vi.mock("@/features/bookings/services/report-booking", () => ({
  reportBookingError: vi.fn(async (error: unknown, step: string) => {
    reports.push({ step, message: error instanceof Error ? error.message : String(error) })
  }),
}))

import type { BookingRecord, EnabledBookingConfig } from "@/integrations/liteapi/client"
import { runBookingMaintenance } from "@/features/bookings/services/booking-maintenance"
import { settlePendingBooking, warnIfModeMismatch } from "@/features/bookings/services/booking-lifecycle"
import { fakeClient, type Row, type Tables } from "@/test/fake-supabase"

const NOW = new Date("2026-12-01T12:00:00Z")
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString()
const CFG: EnabledBookingConfig = {
  enabled: true,
  mode: "sandbox",
  apiKey: "sand_x",
  dataBase: "d",
  bookBase: "b",
  acceptingNew: true,
  pausedReason: null,
  publishableKey: "pk_test_x",
}

function booking(over: Row = {}): Row {
  return {
    id: "bk-1",
    user_id: "u1",
    trip_id: "t1",
    hotel_id: null,
    status: "pending_confirmation",
    mode: "sandbox",
    payment_timing: "pay_now",
    hotel_name: "Casa do Rio",
    address: null,
    lat: 38.71,
    lng: -9.13,
    check_in: "2026-12-10",
    check_out: "2026-12-12",
    currency: "EUR",
    final_total: null,
    confirmation_code: null,
    booked_at: null,
    cancelled_at: null,
    idempotency_key: "idem-1",
    created_at: ago(30),
    updated_at: ago(20),
    recheck_attempts: 0,
    last_rechecked_at: null,
    escalated_at: null,
    pii_cleared_at: null,
    guest_first_name: "Ana",
    guest_last_name: "Silva",
    guest_email: "ana@example.com",
    ...over,
  }
}

const CONFIRMED: BookingRecord = {
  bookingId: "UYyW8JbNH",
  status: "CONFIRMED",
  clientReference: "idem-1",
  hotelConfirmationCode: "2Q8XK1",
  total: 438.2,
  currency: "EUR",
  checkin: "2026-12-10",
  checkout: "2026-12-12",
  sandbox: true,
  cancellation: { refundable: true, freeUntil: null, policies: [] } as unknown as BookingRecord["cancellation"],
}

function world(rows: Row[]) {
  const tables: Tables = {
    hotel_bookings: rows,
    trips: [{ id: "t1", user_id: "u1", currency: "EUR", budget: null, transportation: null }],
    hotels: [],
    expenses: [],
    trip_days: [],
    transportation: [],
    budget_breakdown: [],
  }
  return { tables, service: fakeClient(tables, { uniqueOn: { expenses: "hotel_booking_id" } }) }
}

beforeEach(() => {
  reports.length = 0
})

describe("settling an unknown outcome", () => {
  it("books it when the provider confirms, and carries it into the trip", async () => {
    const { tables, service } = world([booking()])
    const outcome = await settlePendingBooking({ service, supabase: service, cfg: CFG, findBooking: async () => CONFIRMED }, "u1", "bk-1")
    expect(outcome).toEqual({ kind: "booked" })
    expect(tables.hotel_bookings![0]).toMatchObject({ status: "booked", booking_id: "UYyW8JbNH", confirmation_code: "2Q8XK1" })
    expect(tables.hotels!.some((h) => h.source === "booking")).toBe(true)
  })

  it("fails it only when the provider reports it as not confirmed", async () => {
    const { tables, service } = world([booking()])
    const find = async () => ({ ...CONFIRMED, status: "FAILED" })
    expect(await settlePendingBooking({ service, supabase: service, cfg: CFG, findBooking: find }, "u1", "bk-1")).toEqual({ kind: "failed" })
    expect(tables.hotel_bookings![0]!.status).toBe("failed")
  })

  it("leaves it alone when the provider has no record or can't be reached", async () => {
    const { tables, service } = world([booking()])
    expect(await settlePendingBooking({ service, supabase: service, cfg: CFG, findBooking: async () => null }, "u1", "bk-1")).toEqual({
      kind: "unknown",
      lookupFailed: false,
    })
    const down = async () => {
      throw new Error("LiteAPI timed out")
    }
    expect(await settlePendingBooking({ service, supabase: service, cfg: CFG, findBooking: down }, "u1", "bk-1")).toEqual({
      kind: "unknown",
      lookupFailed: true,
    })
    expect(tables.hotel_bookings![0]!.status).toBe("pending_confirmation")
    expect(reports.map((r) => r.step)).toEqual(["resolve"])
  })

  it("never looks a booking up with a key of the other mode, or for someone else", async () => {
    const find = vi.fn(async () => CONFIRMED)
    const { service } = world([booking({ mode: "live" })])
    expect(await settlePendingBooking({ service, supabase: service, cfg: CFG, findBooking: find }, "u1", "bk-1")).toMatchObject({ kind: "skipped" })
    expect(await settlePendingBooking({ service, supabase: service, cfg: CFG, findBooking: find }, "someone-else", "bk-1")).toMatchObject({
      kind: "skipped",
    })
    expect(find).not.toHaveBeenCalled()
  })
})

describe("the scheduled job", () => {
  it("re-checks pending bookings and settles what the provider answers", async () => {
    const { tables, service } = world([booking(), booking({ id: "bk-2", idempotency_key: "idem-2" })])
    const find = vi.fn(async (_cfg: unknown, ref: string) => (ref === "idem-1" ? CONFIRMED : null))
    const summary = await runBookingMaintenance({ service, cfg: CFG, now: NOW, findBooking: find })
    expect(summary).toMatchObject({ checked: 2, booked: 1, stillUnknown: 1, errors: 0 })
    expect(tables.hotel_bookings!.find((b) => b.id === "bk-1")!.status).toBe("booked")
    // The unanswered one counts an attempt, for the backoff.
    expect(tables.hotel_bookings!.find((b) => b.id === "bk-2")).toMatchObject({ recheck_attempts: 1, last_rechecked_at: NOW.toISOString() })
  })

  it("respects the backoff, and stops asking once the run is out of time", async () => {
    const find = vi.fn(async () => null)
    const backedOff = world([booking({ recheck_attempts: 2, last_rechecked_at: ago(5) })])
    expect((await runBookingMaintenance({ service: backedOff.service, cfg: CFG, now: NOW, findBooking: find })).checked).toBe(0)
    const late = world([booking()])
    const summary = await runBookingMaintenance({ service: late.service, cfg: CFG, now: NOW, findBooking: find, deadline: 0 })
    expect(summary).toMatchObject({ checked: 0, skippedForTime: 1 })
    expect(find).not.toHaveBeenCalled()
  })

  it("rescues a booking whose request died mid-call", async () => {
    const { tables, service } = world([booking({ status: "booking", updated_at: ago(10) })])
    await runBookingMaintenance({ service, cfg: CFG, now: NOW, findBooking: async () => CONFIRMED })
    expect(tables.hotel_bookings![0]!.status).toBe("booked")
  })

  it("moves a dead booking request it can't settle onto the backoff as pending", async () => {
    const { tables, service } = world([booking({ status: "booking", updated_at: ago(10) })])
    await runBookingMaintenance({ service, cfg: CFG, now: NOW, findBooking: async () => null })
    expect(tables.hotel_bookings![0]).toMatchObject({ status: "pending_confirmation", recheck_attempts: 1 })
  })

  it("escalates a booking unknown for 72 hours exactly once, even with booking switched off", async () => {
    const { tables, service } = world([booking({ created_at: ago(73 * 60) })])
    await runBookingMaintenance({ service, cfg: null, now: NOW })
    await runBookingMaintenance({ service, cfg: null, now: NOW })
    expect(reports.filter((r) => r.step === "escalation")).toHaveLength(1)
    expect(tables.hotel_bookings![0]!.escalated_at).toBe(NOW.toISOString())
    expect(tables.hotel_bookings![0]!.status).toBe("pending_confirmation")
  })

  it("escalates a live booking after an hour, a test booking not until 72", async () => {
    const { tables, service } = world([
      booking({ id: "live", mode: "live", created_at: ago(61) }),
      booking({ id: "test", mode: "sandbox", created_at: ago(61) }),
    ])
    await runBookingMaintenance({ service, cfg: null, now: NOW })
    expect(reports.filter((r) => r.step === "escalation")).toHaveLength(1)
    expect(tables.hotel_bookings!.find((b) => b.id === "live")!.escalated_at).toBe(NOW.toISOString())
    expect(tables.hotel_bookings!.find((b) => b.id === "test")!.escalated_at).toBeNull()
  })

  it("re-adds a booked stay that never reached its trip", async () => {
    const { tables, service } = world([
      booking({ status: "booked", booking_id: "B1", final_total: 438.2, confirmation_code: "2Q8XK1" }),
    ])
    const summary = await runBookingMaintenance({ service, cfg: null, now: NOW })
    expect(summary.repaired).toBe(1)
    expect(tables.hotel_bookings![0]!.hotel_id).toBe(tables.hotels!.find((h) => h.source === "booking")!.id)
  })

  it("clears guest details 30 days on, and only then", async () => {
    const day = 24 * 60
    const { tables, service } = world([
      booking({ id: "old-stay", status: "booked", booking_id: "B1", final_total: 1, hotel_id: "h", check_out: "2026-10-31" }),
      booking({ id: "recent-stay", status: "booked", booking_id: "B2", final_total: 1, hotel_id: "h", check_out: "2026-11-15" }),
      booking({ id: "old-cancel", status: "cancelled", cancelled_at: ago(31 * day) }),
      booking({ id: "old-fail", status: "failed", updated_at: ago(31 * day) }),
      booking({ id: "in-flight", created_at: ago(40 * day), updated_at: ago(40 * day) }),
    ])
    const summary = await runBookingMaintenance({ service, cfg: null, now: NOW })
    const byId = (id: string) => tables.hotel_bookings!.find((b) => b.id === id)!
    for (const id of ["old-stay", "old-cancel", "old-fail"]) {
      expect(byId(id)).toMatchObject({ guest_first_name: null, guest_last_name: null, guest_email: null, pii_cleared_at: NOW.toISOString() })
    }
    for (const id of ["recent-stay", "in-flight"]) expect(byId(id).guest_email).toBe("ana@example.com")
    expect(summary.cleared).toBe(3)
  })

  it("keeps going when one booking fails, and counts it", async () => {
    const { service } = world([booking(), booking({ id: "bk-2", idempotency_key: "idem-2" })])
    let calls = 0
    const find = async () => {
      calls += 1
      if (calls === 1) throw new Error("boom")
      return CONFIRMED
    }
    const summary = await runBookingMaintenance({ service, cfg: CFG, now: NOW, findBooking: find })
    expect(summary).toMatchObject({ checked: 2, booked: 1, stillUnknown: 1, errors: 1 })
  })
})

describe("the provider's sandbox flag", () => {
  const row = booking() as unknown as Parameters<typeof warnIfModeMismatch>[2]
  it("is reported loudly when it disagrees with our mode, in either direction", async () => {
    await warnIfModeMismatch(CFG, { ...CONFIRMED, sandbox: true }, row)
    await warnIfModeMismatch({ ...CFG, mode: "live" }, { ...CONFIRMED, sandbox: false }, row)
    await warnIfModeMismatch(CFG, { ...CONFIRMED, sandbox: null }, row)
    expect(reports).toHaveLength(0)
    await warnIfModeMismatch(CFG, { ...CONFIRMED, sandbox: false }, row)
    await warnIfModeMismatch({ ...CFG, mode: "live" }, { ...CONFIRMED, sandbox: true }, row)
    expect(reports.map((r) => r.step)).toEqual(["not-sandbox", "not-sandbox"])
  })
})
