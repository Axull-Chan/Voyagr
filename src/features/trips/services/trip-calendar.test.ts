import { describe, expect, it } from "vitest"

import { makeDays, makeDetail } from "@/features/trips/pdf/test-fixtures"
import { destinationTimeZone } from "@/features/trips/services/destination-timezone"
import {
  buildTripCalendar,
  buildVTimezone,
  escapeText,
  foldLine,
  offsetMinutes,
  zoneTransitions,
} from "@/features/trips/services/trip-calendar"
import { calendarFilename } from "@/features/trips/services/trip-export"

const NOW = new Date(Date.UTC(2026, 11, 9, 10, 30, 5))

/** Unfold (RFC 5545 3.1) and split into logical lines. */
function lines(ics: string): string[] {
  return ics.replace(/\r\n /g, "").split("\r\n").filter(Boolean)
}

function events(ics: string): string[][] {
  const out: string[][] = []
  let current: string[] | null = null
  for (const line of lines(ics)) {
    if (line === "BEGIN:VEVENT") current = []
    else if (line === "END:VEVENT" && current) {
      out.push(current)
      current = null
    } else if (current) current.push(line)
  }
  return out
}

describe("escapeText", () => {
  it("escapes the RFC 5545 specials and newlines", () => {
    expect(escapeText("a\\b;c,d\ne\r\nf")).toBe("a\\\\b\\;c\\,d\\ne\\nf")
  })
  it("replaces other control characters", () => {
    expect(escapeText(`a${String.fromCodePoint(7)}b`)).toBe("a b")
  })
})

describe("foldLine", () => {
  it("leaves a 75-octet line alone and folds a longer one", () => {
    expect(foldLine("x".repeat(75))).toBe("x".repeat(75))
    const folded = foldLine("x".repeat(200))
    const parts = folded.split("\r\n")
    expect(parts[0]).toHaveLength(75)
    for (const part of parts.slice(1)) {
      expect(part.startsWith(" ")).toBe(true)
      expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(75)
    }
    expect(folded.replace(/\r\n /g, "")).toBe("x".repeat(200))
  })
  it("counts UTF-8 bytes and never splits a character", () => {
    const text = "SUMMARY:" + "京都".repeat(40)
    const folded = foldLine(text)
    for (const part of folded.split("\r\n")) {
      expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(75)
    }
    expect(folded.replace(/\r\n /g, "")).toBe(text)
  })
})

describe("time zone helpers", () => {
  it("reads offsets either side of a DST change", () => {
    // Lisbon moves from +00:00 to +01:00 at 01:00 UTC on 29 March 2026.
    expect(offsetMinutes(Date.UTC(2026, 2, 29, 0, 59), "Europe/Lisbon")).toBe(0)
    expect(offsetMinutes(Date.UTC(2026, 2, 29, 1, 0), "Europe/Lisbon")).toBe(60)
    expect(offsetMinutes(Date.UTC(2026, 11, 9), "Asia/Tokyo")).toBe(540)
    expect(offsetMinutes(Date.UTC(2026, 0, 15), "America/St_Johns")).toBe(-210)
  })
  it("finds the transition to the minute", () => {
    const found = zoneTransitions("Europe/Lisbon", Date.UTC(2026, 2, 27), Date.UTC(2026, 2, 31))
    expect(found).toEqual([{ at: Date.UTC(2026, 2, 29, 1, 0), from: 0, to: 60 }])
    expect(zoneTransitions("Asia/Tokyo", Date.UTC(2026, 2, 27), Date.UTC(2026, 3, 30))).toEqual([])
  })
  it("builds a VTIMEZONE with the starting offset and each change", () => {
    const vtz = buildVTimezone("Europe/Lisbon", "2026-03-28", "2026-03-30")
    expect(vtz.join("\n")).toBe(
      [
        "BEGIN:VTIMEZONE",
        "TZID:Europe/Lisbon",
        "BEGIN:STANDARD",
        "DTSTART:19700101T000000",
        "TZOFFSETFROM:+0000",
        "TZOFFSETTO:+0000",
        "END:STANDARD",
        "BEGIN:DAYLIGHT",
        "DTSTART:20260329T010000",
        "TZOFFSETFROM:+0000",
        "TZOFFSETTO:+0100",
        "END:DAYLIGHT",
        "END:VTIMEZONE",
      ].join("\n")
    )
  })
})

describe("buildTripCalendar", () => {
  it("is a well-formed calendar with CRLF line endings", () => {
    const ics = buildTripCalendar(makeDetail(), { timeZone: "Europe/Lisbon", now: NOW })
    expect(ics.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n")).toBe(true)
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true)
    expect(ics.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/)
    for (const line of ics.split("\r\n")) {
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75)
    }
    expect(lines(ics)).toContain("X-WR-TIMEZONE:Europe/Lisbon")
  })

  it("writes each timed activity on the destination clock, with its duration", () => {
    const ics = buildTripCalendar(makeDetail(), { timeZone: "Europe/Lisbon", now: NOW })
    const all = events(ics)
    expect(all).toHaveLength(9)
    const first = all[0] as string[]
    expect(first).toContain("UID:activity-act-1-0@voyagr")
    expect(first).toContain("DTSTAMP:20261209T103005Z")
    expect(first).toContain("DTSTART;TZID=Europe/Lisbon:20260301T093000")
    expect(first).toContain("DTEND;TZID=Europe/Lisbon:20260301T110000")
    expect(first).toContain("SUMMARY:Visit Museu do Azulejo 1.1")
    expect(first).toContain("LOCATION:Rua da Madre de Deus 4")
    expect(first).toContain("DESCRIPTION:Allow at least an hour.\\n\\nDay 1 of Lisbon in March.")
    // A VTIMEZONE is included for every TZID used.
    expect(lines(ics)).toContain("TZID:Europe/Lisbon")
  })

  it("uses floating times when no zone is known", () => {
    const ics = buildTripCalendar(makeDetail(), { timeZone: null, now: NOW })
    expect(ics).not.toContain("TZID")
    expect(lines(ics)).toContain("DTSTART:20260301T093000")
    // A zone the runtime doesn't recognise is treated the same way.
    expect(buildTripCalendar(makeDetail(), { timeZone: "Mars/Olympus", now: NOW })).not.toContain("TZID")
  })

  it("rolls an activity that runs past midnight into the next day", () => {
    const days = makeDays(1)
    days[0]!.activities = [{ ...days[0]!.activities[2]!, start_time: "23:30:00", duration_minutes: 90 }]
    const ics = buildTripCalendar(makeDetail({ days }), { timeZone: "Europe/Lisbon", now: NOW })
    expect(lines(ics)).toContain("DTEND;TZID=Europe/Lisbon:20260302T010000")
  })

  it("never invents a time or an end", () => {
    const days = makeDays(1)
    days[0]!.activities = [
      { ...days[0]!.activities[0]!, id: "untimed", start_time: null as unknown as string },
      { ...days[0]!.activities[1]!, id: "open-ended", duration_minutes: null as unknown as number },
    ]
    const ics = buildTripCalendar(makeDetail({ days }), { timeZone: "Europe/Lisbon", now: NOW })
    const [untimed, openEnded] = events(ics)
    expect(untimed).toContain("DTSTART;VALUE=DATE:20260301")
    expect(untimed).toContain("DTEND;VALUE=DATE:20260302")
    expect(untimed!.find((l) => l.startsWith("SUMMARY:"))).toContain("(no set time)")
    expect(openEnded).toContain("DTSTART;TZID=Europe/Lisbon:20260301T140000")
    expect(openEnded!.some((l) => l.startsWith("DTEND"))).toBe(false)
  })

  it("skips days without a date and does not export restaurants", () => {
    const days = makeDays(2)
    days[1]!.date = null as unknown as string
    const ics = buildTripCalendar(makeDetail({ days }), { timeZone: null, now: NOW })
    expect(events(ics)).toHaveLength(3)
    expect(ics).not.toContain("Tasca do Rui")
  })

  it("escapes user text in titles and descriptions", () => {
    const days = makeDays(1)
    days[0]!.activities = [{ ...days[0]!.activities[0]!, title: "Tea, cake; then\nwalk" }]
    const ics = buildTripCalendar(makeDetail({ days, trip: { ...makeDetail().trip, title: "A, B" } }), {
      timeZone: null,
      now: NOW,
    })
    expect(lines(ics)).toContain("SUMMARY:Tea\\, cake\\; then\\nwalk")
    expect(lines(ics)).toContain("X-WR-CALNAME:A\\, B")
  })

  it("leaves example stays out, even a dated primary one", () => {
    const hotels = [
      { id: "m1", name: "Example hotel in Lisbon", address: null, source: "mock", is_primary: true,
        check_in_date: "2026-03-01", check_out_date: "2026-03-03", lat: null, lng: null },
    ]
    const ics = buildTripCalendar(makeDetail({ hotels }), { timeZone: null, now: NOW })
    expect(ics).not.toContain("Example hotel")
  })

  it("exports the primary real stay as planned, not booked, through check-out day", () => {
    const hotels = [
      { id: "h1", name: "Hotel Real", address: "Rua 1", source: "opentripmap", is_primary: true,
        check_in_date: "2026-03-01", check_out_date: "2026-03-03", lat: 38.7, lng: -9.1 },
      { id: "h2", name: "Other Option", address: null, source: "opentripmap", is_primary: false,
        check_in_date: "2026-03-01", check_out_date: "2026-03-03", lat: null, lng: null },
    ]
    const ics = buildTripCalendar(makeDetail({ hotels }), { timeZone: null, now: NOW })
    const stay = events(ics)[0] as string[]
    expect(stay).toContain("SUMMARY:Planned stay (not booked): Hotel Real")
    expect(stay).toContain("DTSTART;VALUE=DATE:20260301")
    expect(stay).toContain("DTEND;VALUE=DATE:20260304")
    expect(stay).toContain("TRANSP:TRANSPARENT")
    expect(stay).toContain("GEO:38.700000;-9.100000")
    expect(ics).not.toContain("Other Option")
  })

  it("exports booked stays with their confirmation, and labels a test booking", () => {
    const hotels = [
      { id: "b1", name: "Booked Inn", address: null, source: "booking", is_primary: true,
        check_in_date: "2026-03-01", check_out_date: "2026-03-03", lat: null, lng: null },
      { id: "h1", name: "Hotel Real", address: null, source: "opentripmap", is_primary: false,
        check_in_date: "2026-03-01", check_out_date: "2026-03-03", lat: null, lng: null },
    ]
    const booking = {
      hotel_id: "b1", status: "booked", mode: "sandbox", confirmation_code: "2Q8XK1", final_total: 300,
      currency: "EUR", refundable_until: null, cancellation_policy: null, check_in: "2026-03-01", check_out: "2026-03-03",
    }
    const ics = buildTripCalendar(makeDetail({ hotels, stayBookings: [booking] }), { timeZone: null, now: NOW })
    const stays = events(ics).filter((e) => e.some((l) => l.startsWith("UID:stay-")))
    expect(stays).toHaveLength(1)
    expect(stays[0]).toContain("SUMMARY:Test booking: Booked Inn")
    expect(stays[0]!.find((l) => l.startsWith("DESCRIPTION:"))).toContain("Test booking · 2Q8XK1")
    expect(stays[0]!.find((l) => l.startsWith("DESCRIPTION:"))).toContain("nothing was charged")

    const live = buildTripCalendar(
      makeDetail({ hotels, stayBookings: [{ ...booking, mode: "live" }] }),
      { timeZone: null, now: NOW }
    )
    expect(lines(live)).toContain("SUMMARY:Hotel: Booked Inn")
    expect(live).not.toContain("nothing was charged")
  })
})

describe("destinationTimeZone", () => {
  it("looks the zone up from a stay, else an activity", () => {
    const kyoto = [{ id: "h", name: "x", source: "opentripmap", is_primary: true, lat: 35.0116, lng: 135.7681 }]
    expect(destinationTimeZone(makeDetail({ hotels: kyoto }))).toBe("Asia/Tokyo")
    const days = makeDays(1)
    days[0]!.activities = [{ ...days[0]!.activities[0]!, lat: 38.7078, lng: -9.1366 } as never]
    expect(destinationTimeZone(makeDetail({ days, hotels: [] }))).toBe("Europe/Lisbon")
  })
  it("is null when nothing in the trip has a usable location", () => {
    expect(destinationTimeZone(makeDetail({ hotels: [] }))).toBeNull()
    const bad = [{ id: "h", name: "x", source: "opentripmap", is_primary: true, lat: 200, lng: 0 }]
    expect(destinationTimeZone(makeDetail({ hotels: bad }))).toBeNull()
  })
})

describe("calendarFilename", () => {
  it("uses the whitelist slug", () => {
    expect(calendarFilename('../Kyoto "spring"\r\n')).toBe("kyoto-spring.ics")
  })
})

describe("flights in the calendar", () => {
  it("adds each flight at its destination-local time, with no invented end", () => {
    const flights = [
      { id: "f1", direction: "inbound", airline: "KLM", flight_number: "KL1691", from_airport: "AMS", to_airport: "LIS", booking_reference: "ABC123", local_date: "2026-03-01", local_time: "09:40:00" },
    ]
    const ics = buildTripCalendar(makeDetail({ flights }), { timeZone: "Europe/Lisbon", now: NOW })
    const ev = events(ics).find((e) => e.includes("UID:flight-f1@voyagr"))!
    expect(ev).toContain("SUMMARY:Land: KL1691 (KLM)\\, AMS to LIS")
    expect(ev).toContain("DTSTART;TZID=Europe/Lisbon:20260301T094000")
    expect(ev.some((l) => l.startsWith("DTEND"))).toBe(false)
    expect(ev).toContain("LOCATION:LIS")
    expect(ev.find((l) => l.startsWith("DESCRIPTION:"))).toContain("Booking reference ABC123.")
  })
})
