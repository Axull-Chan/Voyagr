import { describe, expect, it } from "vitest"

import {
  applyBookedStay,
  applyCancelledStay,
  bookedStayValues,
  bookingExpenseValues,
  cancelledExpensePlan,
  primaryStayChanges,
  type ApplyDeps,
} from "@/features/bookings/services/apply-booking"
import { budgetLineUpdates } from "@/features/trips/services/itinerary-cost-sync"

// ---------------------------------------------------------------------------
// A tiny in-memory stand-in for the Supabase query builder: enough of
// select/insert/update/delete with eq/neq/is filters to run the orchestration
// against plain arrays and look at what it wrote.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>
type Tables = Record<string, Row[]>

function fakeClient(tables: Tables, opts: { failOn?: string[]; uniqueOn?: Record<string, string> } = {}) {
  let nextId = 1
  const from = (table: string) => {
    const filters: ((r: Row) => boolean)[] = []
    let op: "select" | "insert" | "update" | "delete" = "select"
    let payload: Row | null = null
    let returning = false
    let single: "one" | "maybe" | null = null

    const run = () => {
      const key = `${op}:${table}`
      if (opts.failOn?.includes(key)) return { data: null, error: { message: `fail ${key}`, code: "XX000" } }
      const rows = (tables[table] ??= [])
      if (op === "insert") {
        const uniq = opts.uniqueOn?.[table]
        if (uniq && payload && payload[uniq] != null && rows.some((r) => r[uniq] === payload![uniq])) {
          return { data: null, error: { message: "duplicate", code: "23505" } }
        }
        const row = { id: `new-${nextId++}`, created_at: "2026-11-28T12:00:00Z", ...payload }
        rows.push(row)
        return { data: single ? row : [row], error: null }
      }
      const hit = rows.filter((r) => filters.every((f) => f(r)))
      if (op === "update") {
        for (const r of hit) Object.assign(r, payload)
        return { data: returning ? hit.map((r) => ({ id: r.id })) : null, error: null }
      }
      if (op === "delete") {
        tables[table] = rows.filter((r) => !hit.includes(r))
        return { data: null, error: null }
      }
      if (single) return { data: hit[0] ?? null, error: null }
      return { data: hit, error: null }
    }

    const builder = {
      select() {
        if (op !== "select") returning = true
        return builder
      },
      insert(v: Row) {
        op = "insert"
        payload = v
        return builder
      },
      update(v: Row) {
        op = "update"
        payload = v
        return builder
      },
      delete() {
        op = "delete"
        return builder
      },
      eq(col: string, val: unknown) {
        filters.push((r) => r[col] === val)
        return builder
      },
      neq(col: string, val: unknown) {
        filters.push((r) => r[col] !== val)
        return builder
      },
      is(col: string, val: unknown) {
        filters.push((r) => (r[col] ?? null) === val)
        return builder
      },
      maybeSingle() {
        single = "maybe"
        return Promise.resolve(run())
      },
      single() {
        single = "one"
        return Promise.resolve(run())
      },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        return Promise.resolve(run()).then(resolve, reject)
      },
    }
    return builder
  }
  return { from } as unknown as ApplyDeps["supabase"]
}

const BOOKING = {
  id: "bk-1",
  user_id: "u1",
  trip_id: "t1",
  hotel_id: null as string | null,
  status: "booked",
  payment_timing: "pay_now",
  hotel_name: "Casa do Rio",
  address: "Rua do Rio 1, Lisbon",
  lat: 38.71,
  lng: -9.13,
  check_in: "2027-03-01",
  check_out: "2027-03-03",
  currency: "EUR",
  final_total: 438.2,
  confirmation_code: "2Q8XK1",
  booked_at: "2026-11-28T10:00:00Z",
  // PII the trip side must never copy anywhere.
  guest_first_name: "Ana",
  guest_last_name: "Silva",
  guest_email: "ana@example.com",
  booking_id: "PROVIDER-BOOKING-ID",
  idempotency_key: "idem-key",
}

function world(overrides: { booking?: Partial<typeof BOOKING>; tripCurrency?: string; hotels?: Row[]; expenses?: Row[] } = {}) {
  const tables: Tables = {
    hotel_bookings: [{ ...BOOKING, ...overrides.booking }],
    trips: [{ id: "t1", currency: overrides.tripCurrency ?? "EUR" }],
    hotels: overrides.hotels ?? [
      { id: "plan-1", trip_id: "t1", source: "mock", is_primary: true, created_at: "2026-11-01T00:00:00Z" },
      { id: "plan-2", trip_id: "t1", source: "opentripmap", is_primary: false, created_at: "2026-11-02T00:00:00Z" },
    ],
    expenses: overrides.expenses ?? [],
  }
  const synced: string[] = []
  const deps: ApplyDeps = {
    supabase: fakeClient(tables, { uniqueOn: { expenses: "hotel_booking_id" } }),
    service: fakeClient(tables),
    userId: "u1",
    getRates: async (base) => ({
      data: { base, rates: (base === "USD" ? { EUR: 0.9 } : {}) as Record<string, number>, asOf: "2026-11-27" },
      source: "live" as const,
    }),
    syncCosts: async (_c, tripId) => {
      synced.push(tripId)
      return { ok: true, daysUpdated: 0, budgetLinesUpdated: 0, legsUpdated: 0 }
    },
  }
  return { tables, deps, synced }
}

// ---------------------------------------------------------------------------

describe("bookedStayValues", () => {
  const table = { base: "USD", rates: { EUR: 0.9 }, asOf: "2026-11-27" }

  it("records the booked stay in the trip's currency, exact when it's the same currency", () => {
    const v = bookedStayValues(BOOKING, "EUR", { base: "EUR", rates: {}, asOf: "" })
    expect(v.values).toMatchObject({ source: "booking", is_primary: true, total_cost: 438.2, price_per_night: 219.1, nights: 2, rating: null })
    expect(v).toMatchObject({ converted: false, conversionUnavailable: false })
  })

  it("converts a booking priced in another currency, and says so", () => {
    const v = bookedStayValues({ ...BOOKING, currency: "USD", final_total: 500 }, "EUR", table)
    expect(v.values.total_cost).toBe(450)
    expect(v.converted).toBe(true)
  })

  it("leaves the cost unknown rather than guessing when no rate exists", () => {
    const v = bookedStayValues({ ...BOOKING, currency: "JPY", final_total: 50000 }, "EUR", { base: "JPY", rates: {}, asOf: "" })
    expect(v.values.total_cost).toBeNull()
    expect(v.values.price_per_night).toBeNull()
    expect(v.conversionUnavailable).toBe(true)
  })

  it("never carries guest details or provider ids into the stay row", () => {
    const text = JSON.stringify(bookedStayValues(BOOKING as never, "EUR", table).values)
    for (const secret of ["Ana", "Silva", "ana@example.com", "PROVIDER-BOOKING-ID", "idem-key"]) expect(text).not.toContain(secret)
  })
})

describe("primaryStayChanges", () => {
  const stay = (id: string, source: string, is_primary: boolean, created_at = "2026-11-01") => ({ id, source, is_primary, created_at })

  it("makes booked stays primary and demotes every other stay without removing it", () => {
    expect(primaryStayChanges([stay("a", "mock", true), stay("b", "booking", false), stay("c", "opentripmap", false)])).toEqual([
      { id: "a", is_primary: false },
      { id: "b", is_primary: true },
    ])
  })

  it("counts every booked stay of a split stay", () => {
    expect(primaryStayChanges([stay("b1", "booking", true), stay("b2", "booking", false)])).toEqual([{ id: "b2", is_primary: true }])
  })

  it("with nothing booked, promotes the earliest real listing over an example", () => {
    expect(
      primaryStayChanges([stay("ex", "mock", false, "2026-11-01"), stay("real", "opentripmap", false, "2026-11-02")])
    ).toEqual([{ id: "real", is_primary: true }])
    expect(primaryStayChanges([stay("ex", "mock", false)])).toEqual([{ id: "ex", is_primary: true }])
  })

  it("leaves a current primary alone when nothing is booked", () => {
    expect(primaryStayChanges([stay("ex", "mock", true), stay("real", "opentripmap", false)])).toEqual([])
  })
})

describe("bookingExpenseValues", () => {
  it("logs a pay-now booking once, in its own currency, dated the day it was booked", () => {
    expect(bookingExpenseValues(BOOKING)).toEqual({
      trip_id: "t1",
      hotel_booking_id: "bk-1",
      category: "hotels",
      amount: 438.2,
      currency: "EUR",
      description: "Hotel booking: Casa do Rio (confirmation 2Q8XK1)",
      expense_date: "2026-11-28",
    })
  })

  it("logs nothing for a pay-at-hotel booking, or without a known total", () => {
    expect(bookingExpenseValues({ ...BOOKING, payment_timing: "pay_at_hotel" })).toBeNull()
    expect(bookingExpenseValues({ ...BOOKING, final_total: null })).toBeNull()
  })
})

describe("cancelledExpensePlan", () => {
  const base = { paid: 438.2, hotelName: "Casa do Rio" }
  it("removes the expense when there was no fee or a full refund", () => {
    expect(cancelledExpensePlan({ ...base, fee: 0, refund: 438.2 })).toEqual({ kind: "delete" })
    expect(cancelledExpensePlan({ ...base, fee: null, refund: 438.2 })).toEqual({ kind: "delete" })
  })
  it("turns it into the fee when one was charged", () => {
    expect(cancelledExpensePlan({ ...base, fee: 50, refund: 388.2 })).toMatchObject({ kind: "update", amount: 50 })
    expect(cancelledExpensePlan({ ...base, fee: null, refund: 400 })).toMatchObject({ kind: "update", amount: 38.2 })
  })
  it("keeps the spend, labelled, when the provider said neither", () => {
    expect(cancelledExpensePlan({ ...base, fee: null, refund: null })).toEqual({
      kind: "keep",
      description: "Hotel booking: Casa do Rio (cancelled; refund not confirmed)",
    })
  })
})

describe("budget sync with a booked stay", () => {
  const stored = [
    { id: "h", category: "hotels", planned_amount: 300 },
    { id: "f", category: "food", planned_amount: 100 },
  ]
  it("budgets the booked price once the booking is the primary stay", () => {
    const updates = budgetLineUpdates({
      budget: null,
      hotels: [
        { total_cost: 438.2, is_primary: true, source: "booking" },
        { total_cost: 300, is_primary: false, source: "mock" },
      ],
      transport: [],
      activities: [],
      stored,
    })
    expect(updates.find((u) => u.id === "h")).toEqual({ id: "h", plannedAmount: 438 })
  })

  it("keeps the last known accommodation line when the booked cost couldn't be converted", () => {
    const updates = budgetLineUpdates({
      budget: null,
      hotels: [{ total_cost: null, is_primary: true, source: "booking" }],
      transport: [],
      activities: [],
      stored,
    })
    expect(updates.find((u) => u.id === "h")).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------

describe("applyBookedStay", () => {
  it("adds the booked stay as primary, demotes the plan's stays, logs the expense and re-syncs the budget", async () => {
    const { tables, deps, synced } = world()
    const result = await applyBookedStay(deps, "bk-1")
    expect(result.ok).toBe(true)

    const bookedStay = tables.hotels!.find((h) => h.source === "booking")!
    expect(bookedStay).toMatchObject({ trip_id: "t1", name: "Casa do Rio", is_primary: true, total_cost: 438.2 })
    expect(tables.hotel_bookings![0]!.hotel_id).toBe(bookedStay.id)
    // Demoted, not deleted.
    expect(tables.hotels!.filter((h) => h.source !== "booking").map((h) => [h.id, h.is_primary])).toEqual([
      ["plan-1", false],
      ["plan-2", false],
    ])
    expect(tables.expenses).toHaveLength(1)
    expect(tables.expenses![0]).toMatchObject({ hotel_booking_id: "bk-1", amount: 438.2, currency: "EUR", category: "hotels" })
    expect(synced).toEqual(["t1"])
  })

  it("is safe to run twice: one stay, one expense", async () => {
    const { tables, deps } = world()
    await applyBookedStay(deps, "bk-1")
    await applyBookedStay(deps, "bk-1")
    expect(tables.hotels!.filter((h) => h.source === "booking")).toHaveLength(1)
    expect(tables.expenses).toHaveLength(1)
  })

  it("checks for the expense itself before logging, not only relying on the unique index", async () => {
    const { tables, deps } = world()
    deps.supabase = fakeClient(tables) // no unique index in this fake
    await applyBookedStay(deps, "bk-1")
    await applyBookedStay(deps, "bk-1")
    expect(tables.expenses).toHaveLength(1)
  })

  it("logs no expense for a pay-at-hotel booking, but still adds the stay", async () => {
    const { tables, deps } = world({ booking: { payment_timing: "pay_at_hotel" } })
    expect((await applyBookedStay(deps, "bk-1")).ok).toBe(true)
    expect(tables.hotels!.some((h) => h.source === "booking")).toBe(true)
    expect(tables.expenses).toHaveLength(0)
  })

  it("converts a foreign-currency booking into the trip's currency for the stay row; the expense keeps the paid currency", async () => {
    const { tables, deps } = world({ booking: { currency: "USD", final_total: 500 } })
    const result = await applyBookedStay(deps, "bk-1")
    expect(result.converted).toBe(true)
    expect(tables.hotels!.find((h) => h.source === "booking")!.total_cost).toBe(450)
    expect(tables.expenses![0]).toMatchObject({ amount: 500, currency: "USD" })
  })

  it("does nothing to the trip for a booking that isn't confirmed", async () => {
    const { tables, deps, synced } = world({ booking: { status: "pending_confirmation" } })
    expect((await applyBookedStay(deps, "bk-1")).ok).toBe(false)
    expect(tables.hotels!.some((h) => h.source === "booking")).toBe(false)
    expect(tables.expenses).toHaveLength(0)
    expect(synced).toEqual([])
  })

  it("only ever touches the signed-in traveller's own booking", async () => {
    const { tables, deps } = world({ booking: { user_id: "someone-else" } })
    expect((await applyBookedStay(deps, "bk-1")).ok).toBe(false)
    expect(tables.hotels!.some((h) => h.source === "booking")).toBe(false)
  })

  it("removes the new stay again if it can't be linked, so no untracked booked row is left", async () => {
    const { tables, deps } = world()
    deps.service = fakeClient(tables, { failOn: ["update:hotel_bookings"] })
    const result = await applyBookedStay(deps, "bk-1")
    expect(result.ok).toBe(false)
    expect(result.failed).toContain("link stay")
    expect(tables.hotels!.some((h) => h.source === "booking")).toBe(false)
  })
})

describe("applyCancelledStay", () => {
  async function bookedThenCancelled(fee: number | null, refund: number | null, overrides = {}) {
    const w = world(overrides)
    await applyBookedStay(w.deps, "bk-1")
    w.tables.hotel_bookings![0]!.status = "cancelled"
    const result = await applyCancelledStay(w.deps, "bk-1", { fee, refund })
    return { ...w, result }
  }

  it("removes the booked stay, re-promotes a real planned stay, and removes a fully refunded expense", async () => {
    const { tables, result, synced } = await bookedThenCancelled(0, 438.2)
    expect(result.ok).toBe(true)
    expect(tables.hotels!.some((h) => h.source === "booking")).toBe(false)
    expect(tables.hotels!.map((h) => [h.id, h.is_primary])).toEqual([
      ["plan-1", false],
      ["plan-2", true],
    ])
    expect(tables.expenses).toHaveLength(0)
    expect(synced).toEqual(["t1", "t1"])
  })

  it("keeps a charged cancellation fee as the expense", async () => {
    const { tables } = await bookedThenCancelled(50, 388.2)
    expect(tables.expenses).toEqual([expect.objectContaining({ amount: 50, description: "Cancellation fee: Casa do Rio" })])
  })

  it("never removes a planned stay", async () => {
    const w = world()
    w.tables.hotel_bookings![0]!.status = "cancelled"
    w.tables.hotel_bookings![0]!.hotel_id = "plan-2" // a link that somehow points at a planned stay
    await applyCancelledStay(w.deps, "bk-1", { fee: 0, refund: null })
    expect(w.tables.hotels!.map((h) => h.id)).toEqual(["plan-1", "plan-2"])
  })

  it("does nothing for a booking that isn't cancelled", async () => {
    const w = world()
    await applyBookedStay(w.deps, "bk-1")
    expect((await applyCancelledStay(w.deps, "bk-1", { fee: 0, refund: 0 })).ok).toBe(false)
    expect(w.tables.hotels!.some((h) => h.source === "booking")).toBe(true)
  })
})
