"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { PlaneLanding, PlaneTakeoff } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { deleteFlightAction, saveFlightAction } from "@/features/trips/actions/flight.actions"
import type { FlightRow } from "@/features/trips/services/flight-columns"
import { flightLabel, type FlightDirection } from "@/lib/trips/flights"

const COPY: Record<FlightDirection, { title: string; add: string; when: string; whenHelp: string }> = {
  inbound: {
    title: "Arrival flight",
    add: "Add arrival flight",
    when: "Lands",
    whenHelp: "The landing date and time printed on your ticket, at the destination's local time.",
  },
  outbound: {
    title: "Departure flight",
    add: "Add departure flight",
    when: "Departs",
    whenHelp: "The departure date and time printed on your ticket, at the destination's local time.",
  },
}

/**
 * The traveller's own inbound and outbound flights, entered by hand. Saving
 * never changes the itinerary: days that now clash say so, with a one-click
 * fix to review.
 */
export function FlightsPanel({
  tripId,
  flights,
  warnings,
  defaultArrivalDate,
  defaultDepartureDate,
}: {
  tripId: string
  flights: FlightRow[]
  /** Plain-language problems with the flights against the trip's dates. */
  warnings: string[]
  defaultArrivalDate: string | null
  defaultDepartureDate: string | null
}) {
  const [editing, setEditing] = useState<FlightDirection | null>(null)
  const byDirection = (d: FlightDirection) => flights.find((f) => f.direction === d) ?? null

  return (
    <section className="p-5">
      <h2 className="text-day-heading text-foreground">Your flights</h2>
      <p className="text-caption text-muted-foreground mt-1">
        Day one starts after you land and the last day ends before you leave.
      </p>
      <ul className="mt-3 space-y-3">
        {(["inbound", "outbound"] as const).map((direction) => {
          const flight = byDirection(direction)
          const Icon = direction === "inbound" ? PlaneLanding : PlaneTakeoff
          return (
            <li key={direction}>
              {flight ? (
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-foreground flex items-start gap-1.5 text-sm font-semibold">
                      <Icon aria-hidden="true" className="text-primary mt-0.5 size-4 shrink-0" />
                      <span className="min-w-0 [overflow-wrap:anywhere]">{flightLabel(flight)}</span>
                    </p>
                    <p className="text-data-sm text-muted-foreground">
                      {COPY[direction].when} {flight.local_date} at {flight.local_time.slice(0, 5)} local time
                      {flight.booking_reference ? ` · Ref ${flight.booking_reference}` : ""}
                    </p>
                  </div>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(direction)}>
                    Edit
                  </Button>
                </div>
              ) : (
                <Button type="button" variant="outline" size="sm" onClick={() => setEditing(direction)}>
                  <Icon aria-hidden="true" /> {COPY[direction].add}
                </Button>
              )}
            </li>
          )
        })}
      </ul>
      {warnings.length > 0 ? (
        <ul className="text-notice-foreground mt-3 space-y-1 text-xs">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      ) : null}

      {editing ? (
        <FlightDialog
          key={editing}
          tripId={tripId}
          direction={editing}
          flight={byDirection(editing)}
          defaultDate={editing === "inbound" ? defaultArrivalDate : defaultDepartureDate}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </section>
  )
}

function FlightDialog({
  tripId,
  direction,
  flight,
  defaultDate,
  onClose,
}: {
  tripId: string
  direction: FlightDirection
  flight: FlightRow | null
  defaultDate: string | null
  onClose: () => void
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [values, setValues] = useState({
    airline: flight?.airline ?? "",
    flightNumber: flight?.flight_number ?? "",
    fromAirport: flight?.from_airport ?? "",
    toAirport: flight?.to_airport ?? "",
    bookingReference: flight?.booking_reference ?? "",
    localDate: flight?.local_date ?? defaultDate ?? "",
    localTime: flight?.local_time.slice(0, 5) ?? "",
  })
  const copy = COPY[direction]
  const id = (field: string) => `flight-${direction}-${field}`

  function update(field: keyof typeof values) {
    return (event: React.ChangeEvent<HTMLInputElement>) => {
      setValues((v) => ({ ...v, [field]: event.target.value }))
      setError(null)
    }
  }

  function done(warnings: string[], message: string) {
    onClose()
    if (warnings.length > 0) toast.warning(warnings[0])
    else toast.success(message)
    router.refresh()
  }

  function submit(event: React.FormEvent) {
    event.preventDefault()
    startTransition(async () => {
      const result = await saveFlightAction({ tripId, direction, ...values })
      if (!result.ok) {
        setError(result.error)
        return
      }
      done(result.warnings, "Flight saved.")
    })
  }

  function remove() {
    startTransition(async () => {
      const result = await deleteFlightAction({ tripId, direction })
      if (!result.ok) {
        setError(result.error)
        return
      }
      done([], "Flight removed.")
    })
  }

  const text = (field: keyof typeof values, label: string, placeholder: string, max: number) => (
    <div className="grid gap-1.5">
      <Label htmlFor={id(field)}>{label}</Label>
      <Input
        id={id(field)}
        value={values[field]}
        onChange={update(field)}
        placeholder={placeholder}
        maxLength={max}
        autoComplete="off"
      />
    </div>
  )

  return (
    <Dialog open onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent>
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{copy.title}</DialogTitle>
            <DialogDescription>{copy.whenHelp} Only the date and time are required.</DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor={id("date")}>{copy.when} (date)</Label>
              <Input
                id={id("date")}
                type="date"
                required
                value={values.localDate}
                onChange={update("localDate")}
                autoFocus
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={id("time")}>{copy.when} (local time)</Label>
              <Input id={id("time")} type="time" required value={values.localTime} onChange={update("localTime")} />
            </div>
            {text("flightNumber", "Flight number", "e.g. KL867", 12)}
            {text("airline", "Airline", "e.g. KLM", 80)}
            {text("fromAirport", "From", "e.g. Amsterdam (AMS)", 80)}
            {text("toAirport", "To", "e.g. Osaka (KIX)", 80)}
            {text("bookingReference", "Booking reference", "e.g. ABC123", 40)}
          </div>

          {error ? (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          ) : null}

          <DialogFooter>
            {flight ? (
              <Button type="button" variant="ghost" onClick={remove} disabled={isPending} className="sm:mr-auto">
                Remove flight
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={isPending}>
              {isPending ? "Saving…" : "Save flight"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
