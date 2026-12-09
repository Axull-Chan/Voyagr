import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import {
  BOOKING_STEPS,
  BOOKING_STEP_SEVERITY,
  bookingContext,
  bookingSensitiveValues,
  scrubBookingError,
} from "@/lib/bookings/booking-errors"
import { redactPersonalValues } from "@/integrations/core/http"
import { scrubEmails, serialiseError } from "@/lib/monitoring/error-model"

const ROW = {
  guest_first_name: "Ana",
  guest_last_name: "Silva",
  guest_email: "ana.silva@example.com",
  booking_id: "UYyW8JbNH",
  prebook_id: "PB-9f3c21aa",
  rate_id: "offer-xyz-1234567890",
  provider_hotel_id: "lp1a2b3",
  confirmation_code: "2Q8XK1",
  idempotency_key: "0f1e2d3c-4b5a-4968-8776-655443322110",
  payment_transaction_id: "tr_ct_K5NdYC5eG-o4x66FhghMR",
}

describe("booking error contexts", () => {
  it("names every step booking:<step>, with a default severity for each", () => {
    for (const step of BOOKING_STEPS) {
      expect(bookingContext(step)).toBe(`booking:${step}`)
      expect(["error", "warning"]).toContain(BOOKING_STEP_SEVERITY[step])
    }
    expect(bookingContext("book", "unknown")).toBe("booking:book:unknown")
  })

  it("treats lost trip syncs and long-unconfirmed bookings as errors, provider hiccups as warnings", () => {
    expect(BOOKING_STEP_SEVERITY["apply-booked"]).toBe("error")
    expect(BOOKING_STEP_SEVERITY.escalation).toBe("error")
    expect(BOOKING_STEP_SEVERITY["pii-cleanup"]).toBe("error")
    expect(BOOKING_STEP_SEVERITY.resolve).toBe("warning")
    expect(BOOKING_STEP_SEVERITY.search).toBe("warning")
  })

  it("is the only way booking code reports: no raw reportServerError left in it", () => {
    for (const file of [
      "src/features/bookings/actions/booking.actions.ts",
      "src/features/bookings/services/booking-lifecycle.ts",
      "src/features/bookings/services/booking-maintenance.ts",
    ]) {
      const source = readFileSync(join(process.cwd(), file), "utf8")
      expect(source, file).not.toMatch(/reportServerError\(/)
      expect(source, file).not.toMatch(/context: "action:/)
    }
  })
})

describe("scrubbing a booking error", () => {
  it("removes the guest's details and every provider id, also from the cause and stack", () => {
    const cause = new Error(`holder ${ROW.guest_email} rejected for prebook ${ROW.prebook_id}`)
    const error = new Error(`Booking ${ROW.booking_id} for Ana SILVA (ref ${ROW.idempotency_key}) failed`, { cause })
    error.stack = `Error: ${ROW.confirmation_code} at book (${ROW.rate_id}) paid by ${ROW.payment_transaction_id}`
    const scrubbed = scrubBookingError(error, bookingSensitiveValues(ROW))
    const text = `${scrubbed.message}\n${scrubbed.stack}`
    for (const value of Object.values(ROW)) expect(text).not.toContain(value)
    expect(text.toLowerCase()).not.toContain("silva")
    expect(scrubbed.message).toContain("[redacted]")
    expect(scrubbed).not.toHaveProperty("cause")
  })

  it("lists only the values a row actually holds", () => {
    expect(bookingSensitiveValues(null)).toEqual([])
    expect(bookingSensitiveValues({ guest_email: "  ", booking_id: null, prebook_id: "p1" })).toEqual(["p1"])
  })

  it("reports through booking:<step> with the row scrubbed", async () => {
    vi.resetModules()
    const reportServerError = vi.fn(async () => {})
    vi.doMock("@/lib/monitoring/report-server", () => ({ reportServerError }))
    const { reportBookingError } = await import("@/features/bookings/services/report-booking")
    await reportBookingError(new Error(`no answer for ${ROW.guest_email} / ${ROW.booking_id}`), "resolve", {
      row: ROW,
      alsoRedact: ["+351 912 345 678"],
    })
    const [sent, options] = reportServerError.mock.calls[0] as unknown as [Error, { context: string; severity: string }]
    expect(options).toEqual({ context: "booking:resolve", severity: "warning" })
    expect(sent.message).not.toContain(ROW.guest_email)
    expect(sent.message).not.toContain(ROW.booking_id)
    vi.doUnmock("@/lib/monitoring/report-server")
  })
})

describe("personal values in request errors", () => {
  it("redacts names and emails case-insensitively, encoded too, longest first", () => {
    expect(redactPersonalValues("ANA SILVA <ana.silva%40example.com>", ["Ana", "Silva", "ana.silva@example.com"])).toBe(
      "[redacted] [redacted] <[redacted]>"
    )
    // Too short to mean anything, or empty: left alone.
    expect(redactPersonalValues("A b", ["A", "", null, undefined])).toBe("A b")
  })

  it("keeps a guest the provider echoes back out of the error fetchJson throws", async () => {
    const { fetchJson } = await import("@/integrations/core/http")
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 4002, message: "Invalid holder Ana Silva <ana.silva@example.com>" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })
    )
    vi.stubGlobal("fetch", fetchMock)
    try {
      await expect(
        fetchJson("LiteAPI", "https://book.example.test/rates/book", {
          body: {},
          retries: 0,
          redact: ["Ana", "Silva", "ana.silva@example.com"],
        })
      ).rejects.toThrow(/Invalid holder \[redacted\] \[redacted\] <\[redacted\]>/)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("emails in any report", () => {
  it("are replaced wherever they appear, leaving the sentence", () => {
    expect(scrubEmails("Duplicate key (guest_email)=(ana.silva@example.co.uk).")).toBe("Duplicate key (guest_email)=([email]).")
    expect(scrubEmails("user@localhost and a@b and @handle")).toBe("user@localhost and a@b and @handle")
    expect(serialiseError(new Error("x", { cause: "contact bob@example.com" })).message).toBe("x (caused by contact [email])")
  })

  it("never cuts an address in half when clipping a long message", () => {
    // Placed so the clip falls in the middle of the address.
    const max = serialiseError(new Error("y".repeat(100_000))).message.length
    const long = `${"x".repeat(max - 12)} ana.silva@example.com and more`
    const out = serialiseError(new Error(long)).message
    expect(out.length).toBeLessThanOrEqual(max)
    expect(out).not.toMatch(/ana|silva/)
  })

  it("stays fast on huge input, with or without @ signs", () => {
    const t0 = Date.now()
    scrubEmails("a".repeat(500_000))
    scrubEmails("a".repeat(200_000) + "@" + "b".repeat(200_000))
    scrubEmails("a@".repeat(100_000))
    expect(Date.now() - t0).toBeLessThan(1_000)
  })
})
