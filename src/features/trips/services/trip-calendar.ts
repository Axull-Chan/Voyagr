import { bookedStayLabel, bookingFactsForStay, isBookedStay, staysForSummary } from "@/lib/bookings/booked-stay"
import type { TripDetail } from "@/features/trips/queries/trip-detail"
import { flightLabel } from "@/lib/trips/flights"

/**
 * The trip as an iCalendar (.ics) file (RFC 5545): one event per activity,
 * one all-day event per stay, and the traveller's own flights.
 *
 * Times are the destination's wall clock, the same clock the itinerary is
 * planned in. With a known time zone each timed event carries `TZID=<zone>`
 * plus a VTIMEZONE describing that zone over the trip's dates (calendars that
 * don't know IANA names, notably Outlook, need it), so a 09:00 Kyoto stop shows
 * as 09:00 Japan time wherever the reader is. With no zone the times are
 * "floating": 09:00 in whatever zone the reader's calendar is in.
 *
 * Nothing is invented: an activity with no time becomes an all-day event on its
 * day, a missing duration means no end time, and example (placeholder) stays are
 * left out entirely, since a calendar entry has no room for "not a real hotel".
 * Restaurants carry no time, so they are not exported.
 */

export interface CalendarOptions {
  /** IANA zone of the destination, or null for floating times. */
  timeZone: string | null
  /** DTSTAMP: when the file was produced. */
  now: Date
}

const PRODID = "-//Voyagr//Trip calendar//EN"

/* ------------------------------------------------------------------------ */
/* Text encoding                                                             */
/* ------------------------------------------------------------------------ */

/** RFC 5545 3.3.11 TEXT: escape backslash, semicolon, comma; newlines become \n. */
export function escapeText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n")
    // Other control characters aren't allowed in a content line.
    .replace(/\p{Cc}/gu, " ")
}

/**
 * RFC 5545 3.1: lines longer than 75 octets are folded with CRLF + one space.
 * Counted in UTF-8 bytes, and never splitting a character.
 */
export function foldLine(line: string): string {
  const encoder = new TextEncoder()
  const out: string[] = []
  let current = ""
  let bytes = 0
  // The first line may hold 75 octets; continuation lines start with a space, so 74 more.
  let limit = 75
  for (const char of line) {
    const size = encoder.encode(char).length
    if (bytes + size > limit) {
      out.push(current)
      current = char
      bytes = size
      limit = 74
    } else {
      current += char
      bytes += size
    }
  }
  out.push(current)
  return out.join("\r\n ")
}

/* ------------------------------------------------------------------------ */
/* Dates and the time zone                                                   */
/* ------------------------------------------------------------------------ */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2}))?/

function parseDate(value: string | null): { y: number; m: number; d: number } | null {
  const match = value ? DATE_RE.exec(value) : null
  if (!match) return null
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) }
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0")
}

/** "2026-12-09" -> "20261209" */
function icsDate(date: string): string | null {
  const p = parseDate(date)
  return p ? `${pad(p.y, 4)}${pad(p.m)}${pad(p.d)}` : null
}

/** Date plus whole days, as YYYY-MM-DD (UTC arithmetic, so no DST surprises). */
function addDays(date: string, days: number): string | null {
  const p = parseDate(date)
  if (!p) return null
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d + days))
  return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`
}

/** Local wall time on a date plus minutes, as an ICS local date-time ("20261209T090000"). */
function localDateTime(date: string, minutesFromMidnight: number): string | null {
  const p = parseDate(date)
  if (!p) return null
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d, 0, minutesFromMidnight))
  return (
    `${pad(t.getUTCFullYear(), 4)}${pad(t.getUTCMonth() + 1)}${pad(t.getUTCDate())}` +
    `T${pad(t.getUTCHours())}${pad(t.getUTCMinutes())}00`
  )
}

function utcStamp(date: Date): string {
  return (
    `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  )
}

function minutesOf(time: string | null): number | null {
  const match = time ? TIME_RE.exec(time) : null
  if (!match) return null
  const h = Number(match[1])
  const m = Number(match[2])
  if (h > 23 || m > 59) return null
  return h * 60 + m
}

/** True when the runtime knows this IANA zone. */
export function isKnownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/** The zone's UTC offset at an instant, in minutes east of UTC. */
export function offsetMinutes(instantMs: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instantMs))
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"))
  const whole = Math.floor(instantMs / 1000) * 1000
  return Math.round((asUtc - whole) / 60000)
}

export interface ZoneTransition {
  /** The instant the offset changes (ms since epoch). */
  at: number
  from: number
  to: number
}

const HOUR = 3_600_000
const MINUTE = 60_000

/** Offset changes between two instants (hourly scan, then narrowed to the minute). */
export function zoneTransitions(zone: string, startMs: number, endMs: number): ZoneTransition[] {
  const found: ZoneTransition[] = []
  let prevT = startMs
  let prev = offsetMinutes(prevT, zone)
  for (let t = startMs + HOUR; t <= endMs; t += HOUR) {
    const off = offsetMinutes(t, zone)
    if (off !== prev) {
      // Narrow (prevT, t] to the first minute that has the new offset.
      let lo = prevT
      let hi = t
      while (hi - lo > MINUTE) {
        const mid = lo + Math.floor((hi - lo) / 2 / MINUTE) * MINUTE
        if (offsetMinutes(mid, zone) === prev) lo = mid
        else hi = mid
      }
      found.push({ at: hi, from: prev, to: off })
      prev = off
    }
    prevT = t
  }
  return found
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+"
  const abs = Math.abs(minutes)
  return `${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`
}

/**
 * A VTIMEZONE covering [firstDate - 1 day, lastDate + 2 days]: the offset in
 * force at the start, then each change inside the range. Enough for every
 * event in the file; it doesn't try to describe the zone's whole history.
 */
export function buildVTimezone(zone: string, firstDate: string, lastDate: string): string[] {
  const first = parseDate(firstDate)
  const last = parseDate(lastDate)
  if (!first || !last) return []
  const startMs = Date.UTC(first.y, first.m - 1, first.d - 1)
  const endMs = Date.UTC(last.y, last.m - 1, last.d + 2)
  const initial = offsetMinutes(startMs, zone)
  const transitions = zoneTransitions(zone, startMs, endMs)
  const offsets = [initial, ...transitions.map((t) => t.to)]
  const lowest = Math.min(...offsets)
  const kind = (offset: number) => (offset > lowest ? "DAYLIGHT" : "STANDARD")

  const lines = ["BEGIN:VTIMEZONE", `TZID:${zone}`]
  lines.push(
    `BEGIN:${kind(initial)}`,
    "DTSTART:19700101T000000",
    `TZOFFSETFROM:${formatOffset(initial)}`,
    `TZOFFSETTO:${formatOffset(initial)}`,
    `END:${kind(initial)}`
  )
  for (const t of transitions) {
    // An observance's DTSTART is the local time just before the change (in the old offset).
    const local = new Date(t.at + t.from * MINUTE)
    const stamp =
      `${pad(local.getUTCFullYear(), 4)}${pad(local.getUTCMonth() + 1)}${pad(local.getUTCDate())}` +
      `T${pad(local.getUTCHours())}${pad(local.getUTCMinutes())}00`
    lines.push(
      `BEGIN:${kind(t.to)}`,
      `DTSTART:${stamp}`,
      `TZOFFSETFROM:${formatOffset(t.from)}`,
      `TZOFFSETTO:${formatOffset(t.to)}`,
      `END:${kind(t.to)}`
    )
  }
  lines.push("END:VTIMEZONE")
  return lines
}

/* ------------------------------------------------------------------------ */
/* Events                                                                    */
/* ------------------------------------------------------------------------ */

interface CalendarEvent {
  uid: string
  summary: string
  /** Timed: local start/end ("20261209T090000"); all-day: dates ("20261209"). */
  start: string
  end: string | null
  allDay: boolean
  description?: string
  location?: string
  geo?: { lat: number; lng: number }
}

/** The dates the file covers, for the VTIMEZONE. */
function dateSpan(dates: readonly string[]): { first: string; last: string } | null {
  const valid = dates.filter((d) => parseDate(d)).sort()
  if (valid.length === 0) return null
  return { first: valid[0] as string, last: valid[valid.length - 1] as string }
}

function activityEvents(detail: TripDetail): { events: CalendarEvent[]; dates: string[] } {
  const events: CalendarEvent[] = []
  const dates: string[] = []
  for (const day of detail.days) {
    if (!day.date || !parseDate(day.date)) continue
    for (const activity of day.activities) {
      const startMin = minutesOf(activity.start_time)
      const descriptionParts = [activity.description?.trim(), `Day ${day.dayNumber} of ${detail.trip.title}.`]
      const geo =
        activity.lat !== null && activity.lng !== null && Number.isFinite(activity.lat) && Number.isFinite(activity.lng)
          ? { lat: activity.lat, lng: activity.lng }
          : undefined
      const base = {
        uid: `activity-${activity.id}@voyagr`,
        summary: activity.title,
        location: activity.location_name ?? undefined,
        geo,
      }
      if (startMin === null) {
        const end = addDays(day.date, 1)
        const start = icsDate(day.date)
        if (!start || !end) continue
        events.push({
          ...base,
          summary: `${activity.title} (no set time)`,
          start,
          end: icsDate(end),
          allDay: true,
          description: descriptionParts.filter(Boolean).join("\n\n"),
        })
      } else {
        const start = localDateTime(day.date, startMin)
        if (!start) continue
        const duration = activity.duration_minutes
        const end =
          duration !== null && Number.isFinite(duration) && duration > 0
            ? localDateTime(day.date, startMin + duration)
            : null
        events.push({
          ...base,
          start,
          end,
          allDay: false,
          description: descriptionParts.filter(Boolean).join("\n\n"),
        })
      }
      dates.push(day.date)
    }
  }
  return { events, dates }
}

/**
 * Stays: every booked stay, plus, when nothing is booked, the primary planned
 * stay if it is a real listing. Example stays are never exported, and a planned
 * stay says plainly that it isn't booked. All-day from check-in through the
 * check-out day.
 */
function stayEvents(detail: TripDetail): { events: CalendarEvent[]; dates: string[] } {
  const stays = staysForSummary(detail.hotels).filter((h) => h.source !== "mock")
  const booked = stays.filter(isBookedStay)
  const chosen = booked.length > 0 ? booked : stays.filter((h) => h.is_primary).slice(0, 1)

  const events: CalendarEvent[] = []
  const dates: string[] = []
  for (const hotel of chosen) {
    if (!hotel.check_in_date || !hotel.check_out_date) continue
    const start = icsDate(hotel.check_in_date)
    const endExclusive = addDays(hotel.check_out_date, 1)
    if (!start || !endExclusive || hotel.check_out_date < hotel.check_in_date) continue

    const lines = [`Check-in ${hotel.check_in_date}, check-out ${hotel.check_out_date}.`]
    let summary: string
    if (isBookedStay(hotel)) {
      const facts = bookingFactsForStay(hotel.id, detail.stayBookings ?? [])
      const test = facts?.test ?? false
      summary = `${test ? "Test booking" : "Hotel"}: ${hotel.name}`
      lines.unshift(bookedStayLabel(facts?.confirmationCode ?? null, test))
      if (test) lines.push("A test booking: nothing was charged and no room is held.")
    } else {
      summary = `Planned stay (not booked): ${hotel.name}`
      lines.push("Not booked. Prices in Voyagr for this stay are estimates.")
    }
    const geo =
      hotel.lat !== null && hotel.lng !== null && Number.isFinite(hotel.lat) && Number.isFinite(hotel.lng)
        ? { lat: hotel.lat, lng: hotel.lng }
        : undefined
    events.push({
      uid: `stay-${hotel.id}@voyagr`,
      summary,
      start,
      end: icsDate(endExclusive),
      allDay: true,
      description: lines.join("\n"),
      location: hotel.address ?? hotel.name,
      geo,
    })
    dates.push(hotel.check_in_date, hotel.check_out_date)
  }
  return { events, dates }
}

/** Each flight at its destination-local time: landing (inbound) or take-off (outbound). No end is invented. */
function flightEvents(detail: TripDetail): { events: CalendarEvent[]; dates: string[] } {
  const events: CalendarEvent[] = []
  const dates: string[] = []
  for (const flight of detail.flights ?? []) {
    const minutes = minutesOf(flight.local_time)
    const start = minutes === null ? null : localDateTime(flight.local_date, minutes)
    if (!start) continue
    const inbound = flight.direction === "inbound"
    events.push({
      uid: `flight-${flight.id}@voyagr`,
      summary: `${inbound ? "Land" : "Fly out"}: ${flightLabel(flight)}`,
      start,
      end: null,
      allDay: false,
      description: [
        inbound ? "Arrival time as entered from your ticket." : "Departure time as entered from your ticket.",
        flight.booking_reference ? `Booking reference ${flight.booking_reference}.` : null,
      ]
        .filter(Boolean)
        .join("\n"),
      location: (inbound ? flight.to_airport : flight.from_airport) ?? undefined,
    })
    dates.push(flight.local_date)
  }
  return { events, dates }
}

function eventLines(event: CalendarEvent, zone: string | null, stamp: string): string[] {
  const lines = ["BEGIN:VEVENT", `UID:${event.uid}`, `DTSTAMP:${stamp}`]
  if (event.allDay) {
    lines.push(`DTSTART;VALUE=DATE:${event.start}`)
    if (event.end) lines.push(`DTEND;VALUE=DATE:${event.end}`)
  } else {
    const param = zone ? `;TZID=${zone}` : ""
    lines.push(`DTSTART${param}:${event.start}`)
    if (event.end) lines.push(`DTEND${param}:${event.end}`)
  }
  lines.push(`SUMMARY:${escapeText(event.summary)}`)
  if (event.location) lines.push(`LOCATION:${escapeText(event.location)}`)
  if (event.geo) lines.push(`GEO:${event.geo.lat.toFixed(6)};${event.geo.lng.toFixed(6)}`)
  if (event.description) lines.push(`DESCRIPTION:${escapeText(event.description)}`)
  // All-day stays shouldn't block the reader's whole day as "busy".
  if (event.allDay) lines.push("TRANSP:TRANSPARENT")
  lines.push("END:VEVENT")
  return lines
}

export function buildTripCalendar(detail: TripDetail, options: CalendarOptions): string {
  const zone = options.timeZone && isKnownTimeZone(options.timeZone) ? options.timeZone : null
  const activities = activityEvents(detail)
  const stays = stayEvents(detail)
  const flights = flightEvents(detail)
  const events = [...flights.events, ...stays.events, ...activities.events]
  const stamp = utcStamp(options.now)

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${PRODID}`,
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(detail.trip.title)}`,
  ]
  if (zone) lines.push(`X-WR-TIMEZONE:${zone}`)

  const timed = events.some((e) => !e.allDay)
  const span = dateSpan([...activities.dates, ...flights.dates])
  if (zone && timed && span) lines.push(...buildVTimezone(zone, span.first, span.last))

  for (const event of events) lines.push(...eventLines(event, zone, stamp))
  lines.push("END:VCALENDAR")

  return lines.map(foldLine).join("\r\n") + "\r\n"
}
