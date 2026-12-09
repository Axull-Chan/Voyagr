import tzLookup from "tz-lookup"

import { isKnownTimeZone } from "@/features/trips/services/trip-calendar"
import type { TripDetail } from "@/features/trips/queries/trip-detail"

/**
 * The destination's IANA time zone, looked up offline from a real coordinate
 * in the trip: a booked or primary stay first (it is where the traveller
 * sleeps), else the first located activity. Trips store no coordinates of their
 * own. Null when nothing in the trip has a location, or the lookup fails; the
 * calendar then uses floating times rather than guessing a zone.
 *
 * Server only: `tz-lookup` carries a ~150 kB boundary table.
 */
export function destinationTimeZone(detail: TripDetail): string | null {
  const point = firstPoint(detail)
  if (!point) return null
  try {
    const zone = tzLookup(point.lat, point.lng)
    return isKnownTimeZone(zone) ? zone : null
  } catch {
    return null
  }
}

function valid(lat: number | null, lng: number | null): { lat: number; lng: number } | null {
  if (lat === null || lng === null) return null
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  return { lat, lng }
}

function firstPoint(detail: TripDetail): { lat: number; lng: number } | null {
  const stays = [...detail.hotels].sort(
    (a, b) => Number(b.source === "booking") - Number(a.source === "booking") || Number(b.is_primary) - Number(a.is_primary)
  )
  for (const hotel of stays) {
    const p = valid(hotel.lat, hotel.lng)
    if (p) return p
  }
  for (const day of detail.days) {
    for (const activity of day.activities) {
      const p = valid(activity.lat, activity.lng)
      if (p) return p
    }
  }
  return null
}
