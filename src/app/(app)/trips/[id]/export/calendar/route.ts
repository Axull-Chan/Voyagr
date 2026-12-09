import { NextResponse } from "next/server"

import { getTripDetail } from "@/features/trips/queries/trip-detail"
import { destinationTimeZone } from "@/features/trips/services/destination-timezone"
import { buildTripCalendar } from "@/features/trips/services/trip-calendar"
import { calendarFilename } from "@/features/trips/services/trip-export"
import { tripIdSchema } from "@/features/trips/schemas/trip-management.schemas"

/**
 * GET /trips/:id/export/calendar — the trip as an .ics file to import into a
 * calendar app. Same access rules as the JSON export: the middleware requires
 * a session, RLS inside `getTripDetail` 404s someone else's trip, and the
 * response is private and never cached.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  if (!tripIdSchema.safeParse(id).success) {
    return NextResponse.json({ error: "Trip not found." }, { status: 404 })
  }

  const detail = await getTripDetail(id)
  const body = buildTripCalendar(detail, {
    timeZone: destinationTimeZone(detail),
    now: new Date(),
  })

  return new NextResponse(body, {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": `attachment; filename="${calendarFilename(detail.trip.title)}"`,
      "Cache-Control": "private, no-store",
    },
  })
}
