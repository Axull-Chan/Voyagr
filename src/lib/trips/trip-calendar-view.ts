import { bookedStayLabel, bookingFactsForStay, isBookedStay, staysForSummary } from "@/lib/bookings/booked-stay"
import type { StayBookingRow } from "@/lib/bookings/booked-stay"
import { fromMinutes, toMinutes } from "@/lib/trips/activity-schedule"
import { MAX_TRIP_DAYS } from "@/lib/trips/trip-domain"
import {
  ARRIVAL_BUFFER_MINUTES,
  DEPARTURE_BUFFER_MINUTES,
  conflictsWithWindow,
  dayWindow,
  flightLabel,
  inboundOf,
  outboundOf,
  type FlightLike,
} from "@/lib/trips/flights"

/**
 * The trip page's calendar view: what goes on which date, and where in the day.
 *
 * Pure, and built on the server so the client receives plain data. Every time
 * is the destination's wall clock, exactly as stored (activities and flights
 * are both entered and kept in destination-local time), so nothing here
 * converts between zones; the zone name is only a label.
 *
 * Nothing is invented: an activity with no start time is listed as "no set
 * time" rather than placed, and one with no duration gets a short marker whose
 * label states only its start. The flight bands are the same rules the planner
 * uses (`dayWindow`), so the calendar and the generated plan can't disagree.
 */

export interface CalendarActivityInput {
  id: string
  title: string
  location_name: string | null
  start_time: string | null
  duration_minutes: number | null
  time_slot: string | null
  sort_order: number
}

export interface CalendarDayInput {
  dayNumber: number
  date: string | null
  activities: readonly CalendarActivityInput[]
}

export interface CalendarStayInput {
  id: string
  name: string
  source: string | null
  is_primary: boolean
  check_in_date: string | null
  check_out_date: string | null
}

export interface CalendarViewInput {
  days: readonly CalendarDayInput[]
  hotels: readonly CalendarStayInput[]
  stayBookings: readonly StayBookingRow[]
  flights: readonly FlightLike[]
  /**
   * The trip's own dates. Used only when there are no itinerary days yet (a
   * draft), so the calendar can still show the dates, flights and stays.
   */
  tripDates?: { start: string | null; end: string | null }
}

export type StayKind = "booked" | "test" | "planned" | "example"

export interface CalendarStay {
  id: string
  name: string
  kind: StayKind
  /** "Booked · ABC123", "Planned stay (not booked)", ... */
  label: string
  checkIn: string
  checkOut: string
}

export interface PlacedActivity {
  id: string
  title: string
  location: string | null
  /** Minutes after midnight. */
  start: number
  /** Real end, when a duration is known (may pass midnight). */
  end: number | null
  /** End used only for drawing: a marker's height when no duration is known. */
  drawEnd: number
  timeLabel: string
  lane: number
  lanes: number
  clashesWithFlight: boolean
}

export interface UntimedActivity {
  id: string
  title: string
  location: string | null
  slot: string | null
  clashesWithFlight: boolean
}

export type BandKind = "away" | "buffer" | "blocked"

export interface FlightBand {
  kind: BandKind
  /** Minutes after midnight, clipped to the day's visible hours. */
  from: number
  to: number
  label: string
}

export interface FlightMark {
  direction: "inbound" | "outbound"
  minutes: number
  label: string
}

export interface CalendarDayDetail {
  date: string
  dayNumber: number | null
  heading: string
  note: string | null
  blocked: boolean
  timed: PlacedActivity[]
  untimed: UntimedActivity[]
  bands: FlightBand[]
  flights: FlightMark[]
  /** Stays covering this date, with whether it is the check-in or check-out day. */
  stays: { stay: CalendarStay; edge: "check-in" | "check-out" | null }[]
  /** Visible hours, in minutes after midnight. */
  startMinutes: number
  endMinutes: number
  clashCount: number
}

export interface CalendarCell {
  date: string
  dayOfMonth: number
  /** "Nov" on the first cell and on the 1st of a month; else null. */
  monthLabel: string | null
  inRange: boolean
  dayNumber: number | null
  activityCount: number
  arrival: boolean
  departure: boolean
  blocked: boolean
  stayKind: StayKind | null
  clashCount: number
  /** Screen-reader summary of the cell. */
  summary: string
}

export interface TripCalendarView {
  weeks: CalendarCell[][]
  details: Record<string, CalendarDayDetail>
  /** The date selected when the view first opens. */
  initialDate: string
  /** "November 2026", "November – December 2026", "December 2026 – January 2027". */
  rangeLabel: string
  /**
   * False when the dates come from the trip itself because nothing has been
   * planned yet: there is no day list to jump to, and every day is empty.
   */
  hasItinerary: boolean
}

export const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
]
const DAY_START = 6 * 60
const DAY_END = 24 * 60
/** Height given to an activity with no duration, for drawing only. */
const MARKER_MINUTES = 30
/** Flights or stays further than this from the trip's own dates don't stretch the calendar. */
const MAX_EXTRA_DAYS = 7
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

function parse(date: string): Date | null {
  if (!ISO_DATE.test(date)) return null
  const [y, m, d] = date.split("-").map(Number) as [number, number, number]
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.toISOString().slice(0, 10) === date ? t : null
}

export function addDays(date: string, days: number): string {
  const t = parse(date)
  if (!t) return date
  t.setUTCDate(t.getUTCDate() + days)
  return t.toISOString().slice(0, 10)
}

function daysBetween(a: string, b: string): number {
  const ta = parse(a)
  const tb = parse(b)
  if (!ta || !tb) return 0
  return Math.round((tb.getTime() - ta.getTime()) / 86_400_000)
}

/** 0 = Monday ... 6 = Sunday. */
function weekdayIndex(date: string): number {
  const t = parse(date)
  return t ? (t.getUTCDay() + 6) % 7 : 0
}

/** "Tue 24 Nov". */
export function dateHeading(date: string): string {
  const t = parse(date)
  if (!t) return date
  return `${WEEKDAY_LABELS[weekdayIndex(date)]} ${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]}`
}

/** The months a date range covers, for the calendar's caption. */
export function monthRangeLabel(start: string, end: string): string {
  const a = parse(start)
  const b = parse(end)
  if (!a || !b) return ""
  const ya = a.getUTCFullYear()
  const yb = b.getUTCFullYear()
  const ma = MONTH_NAMES[a.getUTCMonth()] as string
  const mb = MONTH_NAMES[b.getUTCMonth()] as string
  if (ya !== yb) return `${ma} ${ya} – ${mb} ${yb}`
  if (ma !== mb) return `${ma} – ${mb} ${ya}`
  return `${ma} ${ya}`
}

/**
 * Which stays the calendar shows, labelled the way the rest of the app labels
 * them: every booked stay; otherwise the primary stay, which may be a real
 * listing (planned, not booked) or an example.
 */
export function calendarStays(hotels: readonly CalendarStayInput[], bookings: readonly StayBookingRow[]): CalendarStay[] {
  const stays = staysForSummary(hotels)
  const booked = stays.filter(isBookedStay)
  const chosen = booked.length > 0 ? booked : stays.filter((h) => h.is_primary).slice(0, 1)
  const out: CalendarStay[] = []
  for (const hotel of chosen) {
    if (!hotel.check_in_date || !hotel.check_out_date) continue
    if (!parse(hotel.check_in_date) || !parse(hotel.check_out_date)) continue
    if (hotel.check_out_date < hotel.check_in_date) continue
    let kind: StayKind
    let label: string
    if (isBookedStay(hotel)) {
      const facts = bookingFactsForStay(hotel.id, bookings)
      const test = facts?.test ?? false
      kind = test ? "test" : "booked"
      label = bookedStayLabel(facts?.confirmationCode ?? null, test)
    } else if (hotel.source === "mock") {
      kind = "example"
      label = "Example stay, not a real listing"
    } else {
      kind = "planned"
      label = "Planned stay (not booked)"
    }
    out.push({ id: hotel.id, name: hotel.name, kind, label, checkIn: hotel.check_in_date, checkOut: hotel.check_out_date })
  }
  return out
}

/**
 * Side-by-side lanes for overlapping activities: each cluster of overlapping
 * blocks shares a lane count, and each block takes the first free lane.
 */
export function assignLanes<T extends { start: number; drawEnd: number }>(items: readonly T[]): (T & { lane: number; lanes: number })[] {
  const sorted = [...items].sort((a, b) => a.start - b.start || a.drawEnd - b.drawEnd)
  const result: (T & { lane: number; lanes: number })[] = []
  let cluster: (T & { lane: number; lanes: number })[] = []
  let clusterEnd = -Infinity
  const closeCluster = () => {
    const lanes = cluster.reduce((max, item) => Math.max(max, item.lane + 1), 0)
    for (const item of cluster) item.lanes = lanes
    result.push(...cluster)
    cluster = []
  }
  for (const item of sorted) {
    if (cluster.length > 0 && item.start >= clusterEnd) closeCluster()
    const laneEnds: number[] = []
    for (const placed of cluster) laneEnds[placed.lane] = Math.max(laneEnds[placed.lane] ?? -Infinity, placed.drawEnd)
    let lane = 0
    while (laneEnds[lane] !== undefined && (laneEnds[lane] as number) > item.start) lane++
    cluster.push({ ...item, lane, lanes: 1 })
    clusterEnd = Math.max(clusterEnd, item.drawEnd)
  }
  if (cluster.length > 0) closeCluster()
  return result
}

function clip(minutes: number, start: number, end: number): number {
  return Math.max(start, Math.min(end, minutes))
}

/**
 * The shaded parts of a day around the traveller's flights: before landing
 * ("away"), landing to free ("buffer"), leaving for the airport to take-off
 * ("buffer") and after take-off ("away"). A blocked day is one band.
 */
export function flightBands(
  date: string,
  flights: readonly FlightLike[],
  startMinutes: number,
  endMinutes: number
): { bands: FlightBand[]; marks: FlightMark[] } {
  const bands: FlightBand[] = []
  const marks: FlightMark[] = []
  const window = dayWindow(date, flights)
  const inbound = inboundOf(flights)
  const outbound = outboundOf(flights)
  const arrival = inbound && inbound.local_date === date ? toMinutes(inbound.local_time) : null
  const departure = outbound && outbound.local_date === date ? toMinutes(outbound.local_time) : null

  if (inbound && arrival !== null) {
    marks.push({ direction: "inbound", minutes: arrival, label: `Land ${fromMinutes(arrival)} · ${flightLabel(inbound)}` })
  }
  if (outbound && departure !== null) {
    marks.push({ direction: "outbound", minutes: departure, label: `Fly out ${fromMinutes(departure)} · ${flightLabel(outbound)}` })
  }
  if (!window) return { bands, marks }

  if (window.blocked && arrival === null && departure === null) {
    bands.push({ kind: "blocked", from: startMinutes, to: endMinutes, label: window.note })
    return { bands, marks }
  }

  const push = (kind: BandKind, from: number, to: number, label: string) => {
    const a = clip(from, startMinutes, endMinutes)
    const b = clip(to, startMinutes, endMinutes)
    if (b > a) bands.push({ kind, from: a, to: b, label })
  }
  if (arrival !== null) {
    push("away", startMinutes, arrival, "Not there yet")
    push("buffer", arrival, arrival + ARRIVAL_BUFFER_MINUTES, `Airport to stay (${ARRIVAL_BUFFER_MINUTES / 60} h after landing)`)
  }
  if (departure !== null) {
    push("buffer", departure - DEPARTURE_BUFFER_MINUTES, departure, `To the airport (${DEPARTURE_BUFFER_MINUTES / 60} h before take-off)`)
    push("away", departure, endMinutes, "Flown out")
  }
  return { bands, marks }
}

function stayCovering(stays: readonly CalendarStay[], date: string): { stay: CalendarStay; edge: "check-in" | "check-out" | null }[] {
  return stays
    .filter((s) => date >= s.checkIn && date <= s.checkOut)
    .map((stay) => ({
      stay,
      edge: date === stay.checkIn ? ("check-in" as const) : date === stay.checkOut ? ("check-out" as const) : null,
    }))
}

const STAY_RANK: Record<StayKind, number> = { booked: 0, test: 1, planned: 2, example: 3 }

function dayDetail(
  date: string,
  day: CalendarDayInput | undefined,
  flights: readonly FlightLike[],
  stays: readonly CalendarStay[]
): CalendarDayDetail {
  const window = dayWindow(date, flights)
  const activities = [...(day?.activities ?? [])].sort((a, b) => a.sort_order - b.sort_order)
  const timedInput: Omit<PlacedActivity, "lane" | "lanes">[] = []
  const untimed: UntimedActivity[] = []
  for (const a of activities) {
    const start = toMinutes(a.start_time)
    const clashesWithFlight = conflictsWithWindow(
      { id: a.id, startTime: a.start_time, durationMinutes: a.duration_minutes },
      window
    )
    const location = a.location_name && a.location_name !== a.title ? a.location_name : null
    if (start === null) {
      untimed.push({ id: a.id, title: a.title, location, slot: a.time_slot, clashesWithFlight })
      continue
    }
    const duration = a.duration_minutes !== null && a.duration_minutes > 0 ? a.duration_minutes : null
    const end = duration === null ? null : start + duration
    const timeLabel =
      end === null
        ? `${fromMinutes(start)}, no duration listed`
        : end >= DAY_END
          ? `${fromMinutes(start)} to after midnight`
          : `${fromMinutes(start)} to ${fromMinutes(end)}`
    timedInput.push({
      id: a.id,
      title: a.title,
      location,
      start,
      end,
      drawEnd: Math.min(DAY_END, end ?? start + MARKER_MINUTES),
      timeLabel,
      clashesWithFlight,
    })
  }

  const flightMinutes = [inboundOf(flights), outboundOf(flights)]
    .filter((f): f is FlightLike => Boolean(f) && f!.local_date === date)
    .map((f) => toMinutes(f.local_time))
    .filter((m): m is number => m !== null)
  const earliestEvent = Math.min(...timedInput.map((t) => t.start), ...flightMinutes, DAY_START)
  const startMinutes = Math.floor(earliestEvent / 60) * 60
  const endMinutes = DAY_END

  const { bands, marks } = flightBands(date, flights, startMinutes, endMinutes)
  const timed = assignLanes(timedInput)
  const covering = stayCovering(stays, date).sort((a, b) => STAY_RANK[a.stay.kind] - STAY_RANK[b.stay.kind])
  return {
    date,
    dayNumber: day?.dayNumber ?? null,
    heading: day ? `Day ${day.dayNumber} · ${dateHeading(date)}` : dateHeading(date),
    note: window?.note ?? null,
    blocked: window?.blocked ?? false,
    timed,
    untimed,
    bands,
    flights: marks,
    stays: covering,
    startMinutes,
    endMinutes,
    clashCount: timed.filter((t) => t.clashesWithFlight).length + untimed.filter((u) => u.clashesWithFlight).length,
  }
}

function cellSummary(detail: CalendarDayDetail): string {
  const parts = [detail.heading]
  const count = detail.timed.length + detail.untimed.length
  if (count > 0) parts.push(count === 1 ? "1 activity" : `${count} activities`)
  for (const mark of detail.flights) parts.push(mark.direction === "inbound" ? "arrival flight" : "departure flight")
  if (detail.blocked) parts.push("no time to plan")
  const stay = detail.stays[0]
  if (stay) parts.push(stay.edge === "check-in" ? `check in at ${stay.stay.name}` : stay.edge === "check-out" ? `check out of ${stay.stay.name}` : `staying at ${stay.stay.name}`)
  if (detail.clashCount > 0) parts.push(detail.clashCount === 1 ? "1 clash with your flight" : `${detail.clashCount} clashes with your flights`)
  return parts.join(", ")
}

/**
 * Empty days covering the trip's own dates, for a trip with no itinerary days
 * yet. Null when the dates are missing, reversed or longer than a trip can be.
 */
function draftDays(dates: CalendarViewInput["tripDates"]): (CalendarDayInput & { date: string })[] | null {
  const start = dates?.start
  const end = dates?.end
  if (!start || !end || !parse(start) || !parse(end)) return null
  if (daysBetween(start, end) + 1 > MAX_TRIP_DAYS) return null
  const days: (CalendarDayInput & { date: string })[] = []
  for (let date = start, n = 1; date <= end; date = addDays(date, 1), n++) {
    days.push({ dayNumber: n, date, activities: [] })
  }
  // Reversed dates leave this empty, which means no calendar.
  return days
}

/**
 * The calendar for a trip, or null when there is nothing to date it by. A trip
 * with itinerary days uses their dates; a trip with none yet (a draft) uses its
 * own start and end, with every day empty. An undated trip gets no calendar.
 */
export function buildTripCalendarView(input: CalendarViewInput): TripCalendarView | null {
  const fromItinerary = input.days.filter((d): d is CalendarDayInput & { date: string } => Boolean(d.date && parse(d.date)))
  const draft = input.days.length === 0 ? draftDays(input.tripDates) : null
  const dated = fromItinerary.length > 0 ? fromItinerary : (draft ?? [])
  if (dated.length === 0) return null

  const tripDates = dated.map((d) => d.date).sort()
  const tripStart = tripDates[0] as string
  const tripEnd = tripDates[tripDates.length - 1] as string
  const stays = calendarStays(input.hotels, input.stayBookings)

  // Stretch to flights and stays just outside the trip (an overnight arrival
  // the day before), but never by more than a week.
  const nearby = [
    ...input.flights.map((f) => f.local_date),
    ...stays.flatMap((s) => [s.checkIn, s.checkOut]),
  ].filter((d) => parse(d) && daysBetween(d, tripStart) <= MAX_EXTRA_DAYS && daysBetween(tripEnd, d) <= MAX_EXTRA_DAYS)
  const all = [...tripDates, ...nearby].sort()
  const rangeStart = all[0] as string
  const rangeEnd = all[all.length - 1] as string

  const byDate = new Map(dated.map((d) => [d.date, d]))
  const details: Record<string, CalendarDayDetail> = {}
  for (let date = rangeStart; date <= rangeEnd; date = addDays(date, 1)) {
    details[date] = dayDetail(date, byDate.get(date), input.flights, stays)
  }

  const gridStart = addDays(rangeStart, -weekdayIndex(rangeStart))
  const gridEnd = addDays(rangeEnd, 6 - weekdayIndex(rangeEnd))
  const weeks: CalendarCell[][] = []
  let week: CalendarCell[] = []
  for (let date = gridStart; date <= gridEnd; date = addDays(date, 1)) {
    const t = parse(date) as Date
    const detail = details[date]
    const first = date === rangeStart || t.getUTCDate() === 1
    week.push({
      date,
      dayOfMonth: t.getUTCDate(),
      monthLabel: detail && first ? (MONTHS[t.getUTCMonth()] as string) : null,
      inRange: Boolean(detail),
      dayNumber: detail?.dayNumber ?? null,
      activityCount: detail ? detail.timed.length + detail.untimed.length : 0,
      arrival: Boolean(detail?.flights.some((f) => f.direction === "inbound")),
      departure: Boolean(detail?.flights.some((f) => f.direction === "outbound")),
      blocked: detail?.blocked ?? false,
      stayKind: detail?.stays[0]?.stay.kind ?? null,
      clashCount: detail?.clashCount ?? 0,
      summary: detail ? cellSummary(detail) : dateHeading(date),
    })
    if (week.length === 7) {
      weeks.push(week)
      week = []
    }
  }

  return {
    weeks,
    details,
    initialDate: tripStart,
    rangeLabel: monthRangeLabel(rangeStart, rangeEnd),
    hasItinerary: fromItinerary.length > 0,
  }
}
