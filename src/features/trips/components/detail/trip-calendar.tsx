"use client"

import { useState } from "react"
import { BedDouble, ListIcon, Plane, TriangleAlert } from "lucide-react"

import { Button } from "@/components/ui/button"
import { fromMinutes } from "@/lib/trips/activity-schedule"
import {
  WEEKDAY_LABELS,
  type BandKind,
  type CalendarCell,
  type CalendarDayDetail,
  type StayKind,
  type TripCalendarView,
} from "@/lib/trips/trip-calendar-view"
import { cn } from "@/lib/utils"
import { usePlanViews } from "@/features/trips/components/detail/trip-plan-views"

/**
 * The trip on a calendar: a month-style grid of the trip's dates, and the
 * chosen date laid out hour by hour with the flight windows shaded.
 *
 * Built from `buildTripCalendarView` on the server; this component only lays it
 * out. Every time is the destination's wall clock. Mobile: the grid is seven
 * `minmax(0, 1fr)` columns, so it can never be wider than its container, and
 * the day timeline is a single column.
 */

/** Height of one hour in the day timeline. */
const HOUR_REM = 2.75

const STAY_BAR: Record<StayKind, string> = {
  booked: "bg-primary",
  test: "border-primary border-t-2 border-dashed",
  planned: "bg-primary/40",
  example: "border-muted-foreground/60 border-t-2 border-dashed",
}

const STAY_LEGEND: Record<StayKind, string> = {
  booked: "Booked stay",
  test: "Test booking",
  planned: "Planned stay",
  example: "Example stay",
}

const STAY_ORDER: StayKind[] = ["booked", "test", "planned", "example"]

const BAND_STYLE: Record<BandKind, string> = {
  away: "bg-muted/80",
  blocked: "bg-muted/80",
  buffer: "bg-notice/70",
}

export function TripCalendar({
  view,
  zoneLabel,
}: {
  view: TripCalendarView
  /** "Lisbon (Europe/Lisbon)", shown as the clock every time is in. */
  zoneLabel: string
}) {
  const [selected, setSelected] = useState(view.initialDate)
  const detail = view.details[selected] ?? view.details[view.initialDate]

  return (
    <div className="space-y-6">
      <p className="text-muted-foreground text-xs">
        All times are local to {zoneLabel}, as on your tickets and in the day list.
      </p>
      {view.hasItinerary ? null : (
        <p className="text-muted-foreground text-sm">
          No stops planned yet. Your dates, flights and stays are shown; generate the itinerary to fill in the days.
        </p>
      )}

      <div>
        <p className="text-foreground mb-2 text-sm font-medium">{view.rangeLabel}</p>
        <div className="text-muted-foreground mb-1 grid grid-cols-7 gap-1 text-center text-[0.6875rem] font-medium" aria-hidden="true">
          {WEEKDAY_LABELS.map((d) => (
            <span key={d}>{d}</span>
          ))}
        </div>
        <ul className="grid grid-cols-7 gap-1" aria-label="Trip dates">
          {view.weeks.flat().map((cell) => (
            <li key={cell.date} className="min-w-0">
              <DateCell cell={cell} selected={cell.date === detail?.date} onSelect={setSelected} />
            </li>
          ))}
        </ul>
        <Legend view={view} />
      </div>

      {detail ? <DayPanel detail={detail} hasItinerary={view.hasItinerary} /> : null}
    </div>
  )
}

function DateCell({
  cell,
  selected,
  onSelect,
}: {
  cell: CalendarCell
  selected: boolean
  onSelect: (date: string) => void
}) {
  if (!cell.inRange) {
    return (
      <div className="text-muted-foreground/40 flex h-16 items-start p-1 text-xs tabular-nums sm:h-20" aria-hidden="true">
        {cell.dayOfMonth}
      </div>
    )
  }
  return (
    <button
      type="button"
      onClick={() => onSelect(cell.date)}
      aria-pressed={selected}
      aria-label={cell.summary}
      className={cn(
        "focus-visible:ring-ring relative flex h-16 w-full min-w-0 flex-col overflow-hidden rounded-sm border p-1 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none sm:h-20",
        selected ? "border-primary bg-primary/10" : "border-border hover:bg-muted/50",
        cell.blocked && !selected && "bg-muted/50"
      )}
    >
      <span className="flex min-w-0 items-baseline gap-1">
        <span className="text-foreground text-xs font-semibold tabular-nums">{cell.dayOfMonth}</span>
        {cell.monthLabel ? (
          <span className="text-muted-foreground hidden truncate text-[0.625rem] sm:inline">{cell.monthLabel}</span>
        ) : null}
      </span>
      {cell.dayNumber !== null ? (
        <span className="text-muted-foreground hidden truncate text-[0.625rem] sm:block">Day {cell.dayNumber}</span>
      ) : null}
      <span className="mt-auto flex min-w-0 flex-wrap items-center gap-x-1 text-[0.625rem] leading-tight">
        {cell.arrival ? <Plane className="text-foreground size-3 shrink-0 rotate-45" aria-hidden="true" /> : null}
        {cell.departure ? <Plane className="text-foreground size-3 shrink-0 -rotate-45" aria-hidden="true" /> : null}
        {cell.activityCount > 0 ? (
          <span className="text-muted-foreground tabular-nums">
            {cell.activityCount}
            <span className="hidden sm:inline"> {cell.activityCount === 1 ? "stop" : "stops"}</span>
          </span>
        ) : null}
        {cell.clashCount > 0 ? <TriangleAlert className="text-notice-foreground size-3 shrink-0" aria-hidden="true" /> : null}
      </span>
      {cell.stayKind ? (
        <span
          className={cn(
            "absolute inset-x-0 bottom-0",
            cell.stayKind === "booked" || cell.stayKind === "planned" ? "h-1" : "h-0.5",
            STAY_BAR[cell.stayKind]
          )}
          aria-hidden="true"
        />
      ) : null}
    </button>
  )
}

/** Only what this trip's calendar actually shows. */
function Legend({ view }: { view: TripCalendarView }) {
  const details = Object.values(view.details)
  const stayKinds = STAY_ORDER.filter((k) => details.some((d) => d.stays.some((s) => s.stay.kind === k)))
  const flights = details.some((d) => d.flights.length > 0)
  const buffers = details.some((d) => d.bands.some((b) => b.kind === "buffer"))
  const clashes = details.some((d) => d.clashCount > 0)
  if (stayKinds.length === 0 && !flights && !buffers && !clashes) return null
  return (
    <ul className="text-muted-foreground mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs" aria-label="Legend">
      {flights ? (
        <li className="flex items-center gap-1.5">
          <Plane className="size-3 rotate-45" aria-hidden="true" /> Flight
        </li>
      ) : null}
      {stayKinds.map((kind) => (
        <li key={kind} className="flex items-center gap-1.5">
          <span className={cn("w-4", kind === "booked" || kind === "planned" ? "h-1" : "h-0", STAY_BAR[kind])} aria-hidden="true" />
          {STAY_LEGEND[kind]}
        </li>
      ))}
      {buffers ? (
        <li className="flex items-center gap-1.5">
          <span className="bg-notice/70 border-notice-border h-3 w-4 border" aria-hidden="true" /> Airport time
        </li>
      ) : null}
      {clashes ? (
        <li className="flex items-center gap-1.5">
          <TriangleAlert className="text-notice-foreground size-3" aria-hidden="true" /> Clashes with a flight
        </li>
      ) : null}
    </ul>
  )
}

/** Where a time sits down the day, as a percentage of the visible hours. */
function pct(minutes: number, detail: CalendarDayDetail): string {
  return `${((minutes - detail.startMinutes) / (detail.endMinutes - detail.startMinutes)) * 100}%`
}

/** How tall a stretch of time is, as a percentage of the visible hours. */
function span(from: number, to: number, detail: CalendarDayDetail): string {
  return `${(Math.max(0, to - from) / (detail.endMinutes - detail.startMinutes)) * 100}%`
}

function DayPanel({ detail, hasItinerary }: { detail: CalendarDayDetail; hasItinerary: boolean }) {
  const planViews = usePlanViews()
  const hours: number[] = []
  for (let m = detail.startMinutes; m < detail.endMinutes; m += 60) hours.push(m)
  const height = `${((detail.endMinutes - detail.startMinutes) / 60) * HOUR_REM}rem`
  const empty = detail.timed.length === 0 && detail.untimed.length === 0

  return (
    <section aria-labelledby={`cal-day-${detail.date}`} className="border-border border-t pt-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 id={`cal-day-${detail.date}`} className="text-day-heading text-foreground">
          {detail.heading}
        </h3>
        {detail.dayNumber !== null && hasItinerary && planViews ? (
          <Button variant="ghost" size="sm" onClick={() => planViews.showDayInList(detail.dayNumber as number)}>
            <ListIcon aria-hidden="true" />
            Open in day list
          </Button>
        ) : null}
      </div>

      <ul className="mt-3 space-y-1.5 text-sm">
        {detail.flights.map((f) => (
          <li key={f.direction} className="text-foreground flex min-w-0 items-start gap-2">
            <Plane className={cn("mt-0.5 size-4 shrink-0", f.direction === "inbound" ? "rotate-45" : "-rotate-45")} aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{f.label}</span>
          </li>
        ))}
        {detail.stays.map(({ stay, edge }) => (
          <li key={stay.id} className="text-foreground flex min-w-0 items-start gap-2">
            <BedDouble className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {edge === "check-in" ? "Check in: " : edge === "check-out" ? "Check out: " : "Staying at "}
              {stay.name}
              <span className="text-muted-foreground"> · {stay.label}</span>
            </span>
          </li>
        ))}
      </ul>

      {detail.note ? (
        <p className="border-notice-border bg-notice text-notice-foreground mt-3 rounded-sm border px-3 py-2 text-sm">
          {detail.note}
          {detail.clashCount > 0
            ? ` ${detail.clashCount === 1 ? "1 stop clashes" : `${detail.clashCount} stops clash`} with your flight.`
            : null}
        </p>
      ) : null}

      {empty ? (
        <p className="text-muted-foreground mt-4 text-sm">
          {detail.dayNumber === null
            ? "Not part of the itinerary."
            : hasItinerary
              ? "Nothing planned this day."
              : "Nothing planned yet."}
        </p>
      ) : null}

      {detail.untimed.length > 0 ? (
        <div className="mt-4">
          <h4 className="text-muted-foreground text-xs font-medium tracking-wide uppercase">No set time</h4>
          <ul className="mt-1.5 space-y-1 text-sm">
            {detail.untimed.map((a) => (
              <li key={a.id} className="text-foreground min-w-0 [overflow-wrap:anywhere]">
                {a.title}
                {a.slot ? <span className="text-muted-foreground"> · {a.slot}</span> : null}
                {a.clashesWithFlight ? <span className="text-notice-foreground"> · clashes with your flight</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {detail.timed.length > 0 || detail.bands.length > 0 ? (
        <div className="mt-4 flex gap-2">
          {/* Hour labels. */}
          <div className="relative w-10 shrink-0" style={{ height }} aria-hidden="true">
            {hours.map((m) => (
              <span
                key={m}
                className="text-muted-foreground absolute right-0 -translate-y-1/2 text-[0.6875rem] tabular-nums first:translate-y-0"
                style={{ top: pct(m, detail) }}
              >
                {fromMinutes(m)}
              </span>
            ))}
          </div>

          <div className="border-border relative min-w-0 flex-1 border-l" style={{ height }}>
            {hours.map((m) => (
              <div key={m} className="border-border/60 absolute inset-x-0 border-t" style={{ top: pct(m, detail) }} aria-hidden="true" />
            ))}

            {/* Flight windows: decoration here; the note and flight lines above say the same in words. */}
            {detail.bands.map((band, i) => (
              <div
                key={`${band.kind}-${i}`}
                aria-hidden="true"
                className={cn("absolute inset-x-0 overflow-hidden px-2 py-1", BAND_STYLE[band.kind])}
                style={{ top: pct(band.from, detail), height: span(band.from, band.to, detail) }}
              >
                <span className="text-muted-foreground block truncate text-[0.6875rem]">{band.label}</span>
              </div>
            ))}
            {detail.flights.map((f) => (
              <div
                key={f.direction}
                aria-hidden="true"
                className="border-foreground absolute inset-x-0 z-10 border-t-2 border-dashed"
                style={{ top: pct(f.minutes, detail) }}
              >
                <span className="bg-background text-foreground absolute right-1 -translate-y-1/2 px-1 text-[0.6875rem] font-medium tabular-nums">
                  {f.direction === "inbound" ? "Land" : "Fly out"} {fromMinutes(f.minutes)}
                </span>
              </div>
            ))}

            <ol aria-label={`Timed stops, ${detail.heading}`}>
              {detail.timed.map((a) => (
                <li
                  key={a.id}
                  className={cn(
                    "absolute z-20 min-h-9 overflow-hidden rounded-sm border-l-2 px-1.5 py-0.5",
                    a.clashesWithFlight
                      ? "border-notice-foreground bg-notice text-notice-foreground"
                      : "border-primary bg-background text-foreground ring-border ring-1"
                  )}
                  style={{
                    top: pct(a.start, detail),
                    height: span(a.start, a.drawEnd, detail),
                    left: `calc(${(a.lane / a.lanes) * 100}% + 0.25rem)`,
                    width: `calc(${100 / a.lanes}% - 0.5rem)`,
                  }}
                >
                  <span className="block truncate text-xs font-medium">{a.title}</span>
                  <span className="block truncate text-[0.6875rem] opacity-80">
                    {a.timeLabel}
                    {a.clashesWithFlight ? " · clashes with your flight" : ""}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        </div>
      ) : null}
    </section>
  )
}
