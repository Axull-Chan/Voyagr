import type { GeneratedItinerary } from "@/lib/ai/types"
import type { MealType } from "@/lib/trips/trip-domain"
import { timeFitsSlot, toMinutes } from "@/lib/trips/activity-schedule"
import { estimateLeg, type GeoPoint } from "@/lib/trips/feasibility"
import { dayCostFromActivities } from "@/lib/trips/itinerary-costs"
import { conflictsWithWindow, dayWindow, type DayWindow, type FlightLike } from "@/lib/trips/flights"

/**
 * The last word on a freshly generated itinerary when the traveller has
 * entered flights, whichever provider produced it: anything that can't happen
 * inside a day's window is left off, with a warning that says so. Nothing is
 * moved to another day or invented; the model was already told the windows,
 * so this only catches what it didn't respect.
 */

/** When each meal is usually eaten (destination clock), to judge whether it fits. */
export const MEAL_WINDOWS: Record<MealType, { start: string; end: string }> = {
  breakfast: { start: "07:00", end: "10:30" },
  lunch: { start: "12:00", end: "15:00" },
  dinner: { start: "18:00", end: "22:00" },
}

export function mealFits(meal: MealType, window: DayWindow | null): boolean {
  if (!window) return true
  if (window.blocked) return false
  const span = MEAL_WINDOWS[meal]
  if (!span) return true
  const start = toMinutes(span.start)!
  const end = toMinutes(span.end)!
  if (window.earliest !== null && end <= window.earliest) return false
  if (window.latestEnd !== null && start >= window.latestEnd) return false
  return true
}

const ARRIVAL_WORD = (w: DayWindow) => (w.earliest !== null && w.latestEnd === null ? "your arrival" : w.latestEnd !== null && w.earliest === null ? "your departure" : "your flights")

export function fitItineraryToFlights(
  itinerary: GeneratedItinerary,
  flights: readonly FlightLike[],
  options: { start: GeoPoint | null; transport: string | null }
): GeneratedItinerary {
  if (flights.length === 0) return itinerary
  const warnings = [...itinerary.warnings]

  const days = itinerary.days.map((day) => {
    const window = dayWindow(day.date, flights)
    if (!window) return day

    const kept = day.activities.filter((a) => {
      const fits =
        !conflictsWithWindow({ id: a.title, startTime: a.startTime, durationMinutes: a.durationMinutes }, window) &&
        // Pushed past its own part of the day by the arrival: it no longer belongs where it says it is.
        (window.earliest === null || timeFitsSlot(a.startTime, a.timeSlot))
      if (!fits) warnings.push(`Left "${a.title}" off day ${day.dayNumber}: it doesn't fit around ${ARRIVAL_WORD(window)}.`)
      return fits
    })
    const restaurants = day.restaurants.filter((r) => {
      const fits = mealFits(r.mealType, window)
      if (!fits) warnings.push(`Left ${r.mealType} at ${r.name} off day ${day.dayNumber}: it doesn't fit around ${ARRIVAL_WORD(window)}.`)
      return fits
    })
    if (kept.length === day.activities.length && restaurants.length === day.restaurants.length) return day

    // A stop whose predecessor was dropped needs its leg measured again.
    const activities = kept.map((a, i) => {
      const originalIndex = day.activities.indexOf(a)
      const previousKept = i === 0 ? null : kept[i - 1]!
      const previousOriginal = originalIndex === 0 ? null : day.activities[originalIndex - 1]!
      if (previousKept === previousOriginal) return a
      const from = previousKept ? { lat: previousKept.lat, lng: previousKept.lng } : options.start
      const leg = from ? estimateLeg(from, { lat: a.lat, lng: a.lng }, options.transport) : null
      return { ...a, travelTimeMinutes: leg?.minutes ?? 0, walkingDistanceKm: leg?.km ?? 0 }
    })
    return {
      ...day,
      activities,
      restaurants,
      estimatedCost: dayCostFromActivities(activities.map((a) => a.estimatedCost)),
    }
  })

  return { ...itinerary, days, warnings }
}
