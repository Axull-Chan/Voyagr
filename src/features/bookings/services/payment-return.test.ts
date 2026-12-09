import { describe, expect, it } from "vitest"

import {
  PAYMENT_MESSAGES,
  isPaymentReturn,
  paymentReturnUrl,
  stepForIntentStatus,
  stepForRedirectStatus,
} from "@/features/bookings/services/payment-return"

describe("after the payment form", () => {
  it("books only once the money is held", () => {
    expect(stepForIntentStatus("succeeded")).toEqual({ kind: "complete" })
    expect(stepForIntentStatus("requires_capture")).toEqual({ kind: "complete" })
  })

  it("waits while the bank is still processing, rather than booking an unpaid room", () => {
    expect(stepForIntentStatus("processing")).toEqual({ kind: "wait", message: PAYMENT_MESSAGES.processing })
    expect(stepForRedirectStatus("processing").kind).toBe("wait")
  })

  it("asks for another try when the payment didn't go through, and says nothing was charged", () => {
    for (const status of ["requires_payment_method", "requires_action", "requires_confirmation", "canceled"]) {
      expect(stepForIntentStatus(status), status).toEqual({ kind: "retry", message: PAYMENT_MESSAGES.failed })
    }
    expect(stepForRedirectStatus("failed").kind).toBe("retry")
    expect(PAYMENT_MESSAGES.failed).toMatch(/nothing was booked or charged/)
  })

  it("lets the provider decide on an answer it doesn't recognise (it refuses unpaid bookings)", () => {
    expect(stepForIntentStatus("something_new")).toEqual({ kind: "complete" })
    expect(stepForRedirectStatus(null)).toEqual({ kind: "complete" })
    expect(stepForRedirectStatus("succeeded")).toEqual({ kind: "complete" })
  })

  it("comes back to the same checkout page, with only our marker", () => {
    expect(paymentReturnUrl("https://voyagr.example", "/trips/t1/stays/b1")).toBe("https://voyagr.example/trips/t1/stays/b1?payment=return")
    expect(isPaymentReturn(new URLSearchParams("payment=return&redirect_status=succeeded"))).toBe(true)
    expect(isPaymentReturn(new URLSearchParams("redirect_status=succeeded"))).toBe(false)
  })
})
