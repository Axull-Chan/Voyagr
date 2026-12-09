import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { IntegrationError } from "@/integrations/core/errors"
import {
  VOYAGR_REF_TAG,
  book,
  cancelBooking,
  fetchInvoicePdf,
  findBookingByReference,
  parseCancellation,
  prebook,
  searchRates,
  toUtcIso,
  type EnabledBookingConfig,
} from "@/integrations/liteapi/client"
import { bookingConfig, LITEAPI_BOOK_BASE, LITEAPI_DATA_BASE } from "@/lib/config/providers"
import { serialiseError } from "@/lib/monitoring/error-model"

/**
 * The LiteAPI client against a stubbed `fetch` — no network, no real key.
 * Shapes follow the provider's documented examples (docs.nuitee.com, Nov 2026).
 */

const KEY = "sand_test-key-0123456789abcdef"
const cfg: EnabledBookingConfig = {
  enabled: true,
  mode: "sandbox",
  apiKey: KEY,
  dataBase: LITEAPI_DATA_BASE,
  bookBase: LITEAPI_BOOK_BASE,
  acceptingNew: true,
  pausedReason: null,
  publishableKey: "pk_test_123",
}

let fetchMock: ReturnType<typeof vi.fn>
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const call = (i = 0) => {
  const [url, init] = fetchMock.mock.calls[i]! as [string, RequestInit]
  return {
    url: new URL(url),
    method: init.method,
    headers: Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
    body: init.body ? JSON.parse(String(init.body)) : undefined,
  }
}
const visible = (e: unknown) =>
  [String(e), JSON.stringify(e, Object.getOwnPropertyNames(e as object)), JSON.stringify(serialiseError(e))].join("\n")

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

const rfnPolicies = {
  refundableTag: "RFN",
  hotelRemarks: [],
  cancelPolicyInfos: [
    { cancelTime: "2026-12-10 08:00:00", amount: 712.39, currency: "EUR", type: "amount", timezone: "GMT" },
    { cancelTime: "2026-12-01 08:00:00", amount: 0, currency: "EUR", type: "amount", timezone: "GMT" },
    { cancelTime: "2026-12-05 12:00:00", amount: 100, currency: "EUR", type: "amount", timezone: "GMT" },
  ],
}

describe("cancellation terms", () => {
  it("converts the provider's GMT times to ISO", () => {
    expect(toUtcIso("2025-11-11 08:00:00")).toBe("2025-11-11T08:00:00Z")
    expect(toUtcIso("2025-11-11 08:00")).toBe("2025-11-11T08:00:00Z")
    expect(toUtcIso("soon")).toBeNull()
  })

  it("is free until the earliest policy that charges, ignoring 0-amount ones", () => {
    expect(parseCancellation(rfnPolicies)).toMatchObject({ refundable: true, freeUntil: "2026-12-05T12:00:00Z" })
  })

  it("never calls a non-refundable rate free, even with refundable parts", () => {
    expect(parseCancellation({ ...rfnPolicies, refundableTag: "NRFN" })).toMatchObject({ refundable: false, freeUntil: null })
    expect(parseCancellation(undefined)).toEqual({ refundable: false, freeUntil: null, policies: [] })
  })
})

describe("searchRates", () => {
  const q = {
    latitude: 38.71,
    longitude: -9.14,
    radius: 300,
    checkin: "2026-12-04",
    checkout: "2026-12-06",
    adults: 2,
    childrenAges: [7],
    currency: "EUR",
    guestNationality: "PT",
  }

  it("searches by location on the data host with the key in X-API-Key, never the URL", async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [], hotels: [] }))
    await searchRates(cfg, q)
    const c = call()
    expect(c.url.toString()).toBe(`${LITEAPI_DATA_BASE}/hotels/rates`)
    expect(c.method).toBe("POST")
    expect(c.headers["x-api-key"]).toBe(KEY)
    expect(c.url.toString()).not.toContain(KEY)
    expect(c.body).toMatchObject({
      latitude: 38.71,
      longitude: -9.14,
      radius: 1000, // provider minimum
      checkin: "2026-12-04",
      checkout: "2026-12-06",
      currency: "EUR",
      guestNationality: "PT",
      occupancies: [{ adults: 2, children: [7] }],
      includeHotelData: true,
    })
  })

  it("joins rates to hotel details, cheapest offer first, and drops hotels with no usable offer", async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        data: [
          {
            hotelId: "lp1",
            roomTypes: [
              { offerId: "B", offerRetailRate: [{ amount: 300, currency: "EUR" }], rates: [{ name: "Suite", boardName: "Room Only", boardType: "RO", cancellationPolicies: rfnPolicies }] },
              { offerId: "A", offerRetailRate: { amount: 210.5, currency: "EUR" }, rates: [{ name: "Double", boardType: "BB", cancellationPolicies: { refundableTag: "NRFN" } }] },
            ],
          },
          { hotelId: "lp2", roomTypes: [{ offerId: "X" }] },
        ],
        hotels: [{ id: "lp1", name: "Casa Azul", address: "Rua 1", latitude: 38.7, longitude: -9.1, thumbnail: "https://img/t.jpg", stars: 4 }],
      })
    )
    const hotels = await searchRates(cfg, q)
    expect(hotels).toHaveLength(1)
    expect(hotels[0]).toMatchObject({ hotelId: "lp1", name: "Casa Azul", lat: 38.7, stars: 4, photo: "https://img/t.jpg" })
    expect(hotels[0]!.offers.map((o) => [o.offerId, o.total])).toEqual([["A", 210.5], ["B", 300]])
    expect(hotels[0]!.offers[1]!.cancellation.freeUntil).toBe("2026-12-05T12:00:00Z")
  })

  it("treats HTTP 200 with error 2001 as no availability, and other 200 errors as errors", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { code: 2001, message: "no availability found" } }))
    await expect(searchRates(cfg, q)).resolves.toEqual([])
    fetchMock.mockResolvedValueOnce(json({ error: { code: 4002, message: "required request field is missing" } }))
    await expect(searchRates(cfg, q)).rejects.toMatchObject({ providerCode: "4002" })
  })
})

describe("prebook", () => {
  it("asks for a payment session with the offer, and reads the three checks and the session", async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        data: {
          prebookId: "PB1",
          price: 438,
          currency: "EUR",
          priceDifferencePercent: 6,
          cancellationChanged: true,
          boardChanged: false,
          roomTypes: [{ rates: [{ name: "Double", boardName: "Breakfast", cancellationPolicies: rfnPolicies }] }],
          // Shapes from the v3 prebook reference (Dec 2026).
          secretKey: "pi_3QxSJ8A4FXPoRk9Y14cv6f1G_secret_psA870CD4S17fSh58skN1TWaG",
          transactionId: "tr_ct_NjePtG_-HHUDCeQ_LrTOS",
        },
      })
    )
    const r = await prebook(cfg, "offer-123")
    const c = call()
    expect(c.url.toString()).toBe(`${LITEAPI_BOOK_BASE}/rates/prebook`)
    expect(c.body).toEqual({ offerId: "offer-123", usePaymentSdk: true })
    expect(r).toMatchObject({ prebookId: "PB1", total: 438, priceDifferencePercent: 6, cancellationChanged: true, roomName: "Double" })
    expect(r.payment).toEqual({
      secretKey: "pi_3QxSJ8A4FXPoRk9Y14cv6f1G_secret_psA870CD4S17fSh58skN1TWaG",
      transactionId: "tr_ct_NjePtG_-HHUDCeQ_LrTOS",
    })
  })

  it("refuses a prebook that came back without a payment session, rather than booking unpaid later", async () => {
    const base = { prebookId: "PB1", price: 438, currency: "EUR" }
    fetchMock.mockResolvedValueOnce(json({ data: { ...base, transactionId: "tr_1" } }))
    await expect(prebook(cfg, "offer-123")).rejects.toMatchObject({ kind: "invalid_response" })
    fetchMock.mockResolvedValueOnce(json({ data: { ...base, secretKey: "pi_1_secret_2" } }))
    await expect(prebook(cfg, "offer-123")).rejects.toMatchObject({ kind: "invalid_response" })
  })

  it("does not retry on its own, and keeps the provider's error code", async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 4016, message: "prebook timeout exceeded" } }, 503))
    await expect(prebook(cfg, "o")).rejects.toMatchObject({ providerCode: "4016" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe("book", () => {
  const req = {
    prebookId: "PB1",
    transactionId: "tr_ct_NjePtG_-HHUDCeQ_LrTOS",
    clientReference: "11111111-2222-4333-8444-555555555555",
    holder: { firstName: "Ana", lastName: "Silva", email: "ana@example.com" },
  }
  const confirmed = {
    data: { bookingId: "BK1", clientReference: req.clientReference, status: "CONFIRMED", hotelConfirmationCode: "HC9", price: 438, currency: "EUR", checkin: "2026-12-04", checkout: "2026-12-06", cancellationPolicies: rfnPolicies },
    sandbox: true,
  }

  it("sends our reference as clientReference and as a findable tag, paid with the prebook's transaction", async () => {
    fetchMock.mockResolvedValueOnce(json(confirmed))
    const r = await book(cfg, req)
    const c = call()
    expect(c.url.toString()).toBe(`${LITEAPI_BOOK_BASE}/rates/book`)
    expect(c.body).toMatchObject({
      prebookId: "PB1",
      clientReference: req.clientReference,
      customTags: { [VOYAGR_REF_TAG]: req.clientReference },
      payment: { method: "TRANSACTION_ID", transactionId: "tr_ct_NjePtG_-HHUDCeQ_LrTOS" },
      holder: { firstName: "Ana", lastName: "Silva", email: "ana@example.com" },
      guests: [{ occupancyNumber: 1, firstName: "Ana", lastName: "Silva", email: "ana@example.com" }],
    })
    expect(c.body.holder).not.toHaveProperty("phone")
    expect(r).toMatchObject({ bookingId: "BK1", status: "CONFIRMED", total: 438, sandbox: true, hotelConfirmationCode: "HC9" })
  })

  it("keeps the provider's description, which is what tells 'payment not completed' apart", async () => {
    fetchMock.mockResolvedValueOnce(
      json({ error: { code: 2014, description: "payment not completed", message: "booking incomplete" } }, 400)
    )
    await expect(book(cfg, req)).rejects.toMatchObject({ status: 400, providerCode: "2014", providerDescription: "payment not completed" })
  })

  it("makes exactly one attempt even on a 5xx or a timeout — a retry could book twice", async () => {
    fetchMock.mockResolvedValue(json({ error: { code: 5000, message: "unable to process request" } }, 500))
    await expect(book(cfg, req)).rejects.toBeInstanceOf(IntegrationError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("keeps 4005 (reference already used) and never leaks the key", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { code: 4005, message: `duplicate booking attempt; key=${KEY}` } }, 400))
    const error = await book(cfg, req).catch((e: unknown) => e)
    expect(error).toMatchObject({ providerCode: "4005" })
    expect(visible(error)).not.toContain(KEY)
  })
  it("never carries the guest or our reference into an error, even when the provider echoes them", async () => {
    fetchMock.mockResolvedValueOnce(
      json(
        {
          error: {
            code: 4002,
            message: `holder ANA SILVA <ana@example.com> invalid for ref ${req.clientReference} txn ${req.transactionId}`,
          },
        },
        400
      )
    )
    const error = await book(cfg, req).catch((e: unknown) => e)
    const text = visible(error)
    for (const value of ["Ana", "ANA", "Silva", "SILVA", "ana@example.com", req.clientReference, req.transactionId]) {
      expect(text).not.toContain(value)
    }
    expect(text).toContain("[redacted]")
  })
})

describe("lookups and cancel", () => {
  it("finds a booking by its exact reference within a booking-date window (the API requires one)", async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        // The list's real shape (sandbox, Nov 2026): snake_case, price as a string,
        // policies as a JSON string — not the single-booking shape.
        count: 2,
        data: [
          { booking_Id: "OTHER", client_reference: "someone-else", status: "CONFIRMED", retail_rate: "1.00", currency: "EUR" },
          {
            booking_Id: "BK1",
            id: 5569090,
            client_reference: "ref-1",
            status: "CONFIRMED",
            retail_rate: "239.71",
            currency: "EUR",
            sandbox: 1,
            hotel_confirmation_code: "test",
            checkin: "2027-01-12",
            checkout: "2027-01-14",
            customTags: { [VOYAGR_REF_TAG]: "ref-1" },
            cancelPolicies: JSON.stringify(rfnPolicies),
          },
        ],
      })
    )
    const found = await findBookingByReference(cfg, "ref-1", new Date("2026-11-28T10:00:00Z"))
    expect(call().url.searchParams.get("bookingStartDate")).toBe("2026-11-27")
    expect(call().url.searchParams.get("bookingEndDate")).toBe("2026-11-30")
    expect(found).toMatchObject({ bookingId: "BK1", total: 239.71, sandbox: true, hotelConfirmationCode: "test" })
    expect(found?.cancellation.freeUntil).toBe("2026-12-05T12:00:00Z")
    // A booking without our reference (even with none at all) is never taken as ours.
    fetchMock.mockResolvedValueOnce(json({ data: [{ booking_Id: "X", status: "CONFIRMED", retail_rate: "1", currency: "EUR" }] }))
    await expect(findBookingByReference(cfg, "ref-2", new Date())).resolves.toBeNull()
  })

  it("cancels with PUT on the booking and reports the refund", async () => {
    fetchMock.mockResolvedValueOnce(json({ data: { bookingId: "BK1", status: "CANCELLED", cancellation_fee: 0, refund_amount: 438, currency: "EUR" }, sandbox: true }))
    const r = await cancelBooking(cfg, "BK1")
    expect(call().method).toBe("PUT")
    expect(call().url.toString()).toBe(`${LITEAPI_BOOK_BASE}/bookings/BK1`)
    expect(r).toEqual({ bookingId: "BK1", status: "CANCELLED", cancellationFee: 0, refundAmount: 438, currency: "EUR", sandbox: true })
  })
})

describe("bookingConfig", () => {
  const LIVE_KEY = "prod_live-key-0123456789"
  const sandbox = { LITEAPI_API_KEY: KEY, LITEAPI_STRIPE_PUBLISHABLE_KEY: "pk_test_abc" }
  const live = { BOOKING_MODE: "live", VERCEL_ENV: "production", LITEAPI_API_KEY: LIVE_KEY, LITEAPI_STRIPE_PUBLISHABLE_KEY: "pk_live_abc" }

  it("is sandbox by default with a sand_ key and a pk_test_ key", () => {
    expect(bookingConfig(sandbox)).toMatchObject({ enabled: true, mode: "sandbox", apiKey: KEY, acceptingNew: true, publishableKey: "pk_test_abc" })
  })

  it("goes live only with BOOKING_MODE=live, the production deployment, a live key and a pk_live_ key", () => {
    expect(bookingConfig(live)).toMatchObject({ enabled: true, mode: "live", acceptingNew: true, publishableKey: "pk_live_abc" })
    for (const vercelEnv of ["preview", "development", undefined]) {
      expect(bookingConfig({ ...live, VERCEL_ENV: vercelEnv }), String(vercelEnv)).toMatchObject({ enabled: false })
    }
    expect(bookingConfig({ ...live, LITEAPI_API_KEY: KEY })).toMatchObject({ enabled: false })
  })

  it("never lets a live key run in sandbox mode, and refuses unknown modes and missing keys", () => {
    expect(bookingConfig({ ...sandbox, LITEAPI_API_KEY: LIVE_KEY })).toMatchObject({ enabled: false })
    expect(bookingConfig({ ...sandbox, BOOKING_MODE: "production" })).toMatchObject({ enabled: false })
    expect(bookingConfig({})).toMatchObject({ enabled: false, reason: "LITEAPI_API_KEY is not set." })
    expect(bookingConfig({ LITEAPI_API_KEY: "  " })).toMatchObject({ enabled: false })
  })

  it("pauses new bookings, but keeps booking enabled, when the payment key is missing or for the other mode", () => {
    for (const pk of [undefined, "pk_live_abc", "sk_test_secret"]) {
      expect(bookingConfig({ ...sandbox, LITEAPI_STRIPE_PUBLISHABLE_KEY: pk }), String(pk)).toMatchObject({
        enabled: true,
        acceptingNew: false,
        publishableKey: null,
      })
    }
    expect(bookingConfig({ ...live, LITEAPI_STRIPE_PUBLISHABLE_KEY: "pk_test_abc" })).toMatchObject({ enabled: true, acceptingNew: false })
  })

  it("has a kill switch that stops new bookings only", () => {
    for (const off of ["off", "OFF", " off "]) {
      expect(bookingConfig({ ...sandbox, BOOKING_ENABLED: off })).toMatchObject({
        enabled: true,
        acceptingNew: false,
        pausedReason: "New hotel bookings are paused for now.",
      })
    }
    expect(bookingConfig({ ...sandbox, BOOKING_ENABLED: "on" })).toMatchObject({ acceptingNew: true })
  })
})

describe("the invoice (receipt)", () => {
  const pdf = (text = "%PDF-1.7 receipt") => new Response(new TextEncoder().encode(text), { status: 200 })

  it("asks the provider's invoice host for the booking's PDF, with the key it requires in the URL", async () => {
    fetchMock.mockResolvedValueOnce(pdf())
    const bytes = await fetchInvoicePdf(cfg, "9EjIcpy7K")
    expect(new TextDecoder().decode(bytes)).toBe("%PDF-1.7 receipt")
    const url = new URL(String(fetchMock.mock.calls[0]![0]))
    expect(`${url.origin}${url.pathname}`).toBe("https://api.wlbl.cloud/v1/invoices/9EjIcpy7K")
    expect(url.searchParams.has("attachment")).toBe(true)
    expect(url.searchParams.get("key")).toBe(KEY)
  })

  it("never lets the key (which is in that URL) into an error", async () => {
    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 404 }))
    fetchMock.mockRejectedValueOnce(new TypeError(`fetch failed for https://api.wlbl.cloud/v1/invoices/X?attachment&key=${KEY}`))
    for (let attempt = 0; attempt < 2; attempt++) {
      const error = await fetchInvoicePdf(cfg, "X").catch((e: unknown) => e)
      expect(error).toBeInstanceOf(IntegrationError)
      expect(visible(error)).not.toContain(KEY)
      expect(visible(error)).not.toContain("wlbl")
    }
  })

  it("refuses something that isn't a PDF (an error page answered with 200)", async () => {
    fetchMock.mockResolvedValueOnce(pdf("<html>Error</html>"))
    await expect(fetchInvoicePdf(cfg, "X")).rejects.toMatchObject({ kind: "invalid_response" })
  })
})
