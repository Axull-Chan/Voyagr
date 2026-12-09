import { describe, expect, it } from "vitest"

import { IntegrationError } from "@/integrations/core/errors"
import { statusAfterBook } from "@/lib/bookings/booking-state"
import { classifyBookFailure, prebookFailureMessage } from "@/features/bookings/services/book-outcome"

const err = (kind: ConstructorParameters<typeof IntegrationError>[1], providerCode?: string) =>
  new IntegrationError("LiteAPI", kind, "x", { providerCode })

describe("classifyBookFailure", () => {
  it("records a booking as failed only when the provider clearly refused it", () => {
    for (const code of ["2001", "2013", "4000", "4002", "4003", "4004", "4006", "4007", "4012", "40010", "4290"]) {
      const f = classifyBookFailure(err("invalid_response", code))
      expect(f.outcome.kind, code).toBe("declined")
      expect(statusAfterBook(f.outcome as never)).toBe("failed")
    }
  })

  it("never records a possibly-taken booking as failed", () => {
    const maybe = [
      err("unavailable"), // timeout, network, 5xx
      err("unavailable", "2014"), // booking incomplete
      err("unavailable", "5000"),
      err("invalid_response"), // a 200 we couldn't read
      err("invalid_response", "99999"), // a code we don't know
      new Error("socket hang up"),
      "weird",
    ]
    for (const e of maybe) {
      const f = classifyBookFailure(e)
      expect(f.outcome.kind).toBe("unknown")
      expect(statusAfterBook(f.outcome as never)).toBe("pending_confirmation")
    }
  })

  it("treats a reused reference as 'look it up', not success or failure", () => {
    expect(classifyBookFailure(err("invalid_response", "4005")).outcome.kind).toBe("duplicate")
  })
  // From the v3 book reference's own examples (Dec 2026).
  const lite = (status: number, code: string, description?: string) =>
    new IntegrationError("LiteAPI", status >= 500 ? "unavailable" : "invalid_response", "x", {
      status,
      providerCode: code,
      providerDescription: description,
    })

  it("never fails a booking on 2001 when it means 'already being booked' (409) or 'retry later' (503)", () => {
    for (const status of [409, 503]) {
      const f = classifyBookFailure(lite(status, "2001", "this prebook is already being booked by another request"))
      expect(f.outcome.kind, String(status)).toBe("unknown")
      expect(statusAfterBook(f.outcome as never)).toBe("pending_confirmation")
    }
    expect(classifyBookFailure(lite(400, "2001")).outcome.kind).toBe("declined")
  })

  it("treats 410/4012 (rate expired) as refused", () => {
    expect(classifyBookFailure(lite(410, "4012", "booking not confirmed")).outcome.kind).toBe("declined")
  })

  it("sends an uncompleted payment back to checking the room, with nothing charged", () => {
    const f = classifyBookFailure(lite(400, "2014", "payment not completed"))
    expect(f.outcome.kind).toBe("payment_not_completed")
    expect(statusAfterBook(f.outcome as never)).toBe("room_selected")
    expect(f.message).toMatch(/nothing was booked or charged/)
  })

  it("keeps every other 2014 'booking incomplete' as unknown", () => {
    for (const d of ["payment retrieval failed", "prebookId is not associated to the requested transactionId", "booking incomplete, booking data was not updated", undefined]) {
      expect(classifyBookFailure(lite(400, "2014", d)).outcome.kind, String(d)).toBe("unknown")
    }
  })
})

describe("prebookFailureMessage", () => {
  it("sends the traveller back to search when the offer is gone", () => {
    expect(prebookFailureMessage(err("invalid_response", "2001"))).toMatchObject({ retryable: false })
    expect(prebookFailureMessage(err("unavailable", "4020"))).toMatchObject({ retryable: false })
  })

  it("lets a timeout be retried", () => {
    expect(prebookFailureMessage(err("invalid_response", "4016"))).toMatchObject({ retryable: true })
    expect(prebookFailureMessage(err("unavailable"))).toMatchObject({ retryable: true })
  })
})
