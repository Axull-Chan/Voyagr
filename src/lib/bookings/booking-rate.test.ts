import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import {
  BOOKING_RATE_LIMITS,
  consumeBookingRate,
  parseRateResponse,
  rateLimitMessage,
  retryWording,
} from "@/lib/bookings/booking-rate"

const MIGRATION = readFileSync(
  join(process.cwd(), "supabase/migrations/20261205090000_booking_payments_and_rate_limits.sql"),
  "utf8"
)

const client = (answer: { data?: unknown; error?: unknown } | Error) => ({
  calls: [] as { fn: string; args: unknown }[],
  rpc(fn: "consume_booking_rate", args: { p_kind: string }) {
    this.calls.push({ fn, args })
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ data: answer.data ?? null, error: answer.error ?? null })
  },
})

describe("booking rate limits", () => {
  it("match the limits written in the database function (the only ones that are enforced)", () => {
    expect(MIGRATION).toContain(
      `when 'search' then ${BOOKING_RATE_LIMITS.search} when 'prebook' then ${BOOKING_RATE_LIMITS.prebook} else null`
    )
    expect(BOOKING_RATE_LIMITS).toEqual({ search: 60, prebook: 20 })
  })

  it("sends only the kind: the limit is never taken from the caller", async () => {
    const c = client({ data: { allowed: true, limit: 60, remaining: 59 } })
    expect(await consumeBookingRate(c, "search")).toEqual({ allowed: true })
    expect(c.calls).toEqual([{ fn: "consume_booking_rate", args: { p_kind: "search" } }])
  })

  it("honours a refusal, with when to try again rounded up", async () => {
    const refused = await consumeBookingRate(client({ data: { allowed: false, limit: 20, retry_after_seconds: 61 } }), "prebook")
    expect(refused).toEqual({
      allowed: false,
      message: "You've reached the limit of 20 price checks an hour. Please try again in 2 minutes.",
    })
    expect(parseRateResponse("search", { allowed: false })).toEqual({
      allowed: false,
      message: rateLimitMessage("search", 3600),
    })
  })

  it("fails open, and says so, when the limiter itself is broken", async () => {
    for (const answer of [{ error: { code: "PGRST202" } }, { data: "nonsense" }, { data: { allowed: "yes" } }, new Error("network")]) {
      const decision = await consumeBookingRate(client(answer), "search")
      expect(decision).toMatchObject({ allowed: true, failedOpen: true })
    }
  })

  it("words the wait", () => {
    expect([retryWording(1), retryWording(60), retryWording(61), retryWording(3599), retryWording(0)]).toEqual([
      "in 1 minute",
      "in 1 minute",
      "in 2 minutes",
      "in about an hour",
      "in 1 minute",
    ])
  })
})
