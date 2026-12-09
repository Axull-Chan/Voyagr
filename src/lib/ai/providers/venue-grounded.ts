import { ACCOMMODATION_NOUN, accommodationMultiplier } from "@/lib/ai/pricing"
import { ACTIVITIES_PER_DAY } from "@/lib/ai/providers/mock-provider"
import { resolveDestination } from "@/lib/ai/providers/mock-catalog"
import { reconcileWeatherWarnings } from "@/lib/ai/providers/weather-warnings"
import { haversineKm, planDayRoute } from "@/lib/trips/feasibility"
import { dayWindow, flightLabel, inboundOf, outboundOf } from "@/lib/trips/flights"
import { dayCostFromActivities, planBudgetLines } from "@/lib/trips/itinerary-costs"
import type {
  GeneratedActivity,
  GeneratedDay,
  GeneratedHotel,
  GeneratedItinerary,
  GeneratedRestaurant,
  GeneratedTransport,
  GeneratedWeather,
  ItineraryRequest,
  SourcedContext,
  SourcedVenue,
} from "@/lib/ai/types"
import { addDays, MEAL_TYPES, TIME_SLOTS, TRANSPORT_MODES, type BudgetCategory } from "@/lib/trips/trip-domain"

/**
 * Shared between every "real model, grounded in real venues" provider —
 * OpenAI and Gemini so far, and whichever comes after.
 *
 * The two providers disagree on how to *express* a JSON Schema (OpenAI wants
 * `type: [x, "null"]`; Gemini wants a separate `nullable: true` flag on a
 * scalar type — see each provider's own `buildSchema`) and obviously on how
 * to *call* their APIs, but everything downstream of "the model handed back
 * an object shaped like `ModelItinerary`" is identical: which real venue a
 * `venueId` resolves to, how a day's weather is populated, how the budget is
 * computed. Splitting on the axis of "differs per provider" vs. "true no
 * matter which model answered" is what this file is.
 */

export const MAX_ATTRACTION_CANDIDATES = 40
export const MAX_RESTAURANT_CANDIDATES = 25

// ---------------------------------------------------------------------------
// Geometry
//
// Travel time and walking distance have no real source in this app (no
// routing/directions provider is wired up — see CLAUDE.md's Phase 5 notes).
// Deriving them from the real coordinates of the real, resolved venues is
// strictly better than the mock's pure `jitterCoord`-adjacent random numbers:
// it is still an estimate, but now one grounded in the actual places chosen,
// rather than a number with no relationship to anything on the page.
// ---------------------------------------------------------------------------

// Distance maths and leg estimates live in lib/trips/feasibility.ts, shared
// with the trip page's feasibility checks and the post-edit resync.

function round(value: number, dp = 0): number {
  const factor = 10 ** dp
  return Math.round(value * factor) / factor
}

// ---------------------------------------------------------------------------
// The shape every provider's model must produce.
//
// Deliberately thinner than `GeneratedItinerary` — every field a real place's
// name, point, category or cost-tier would otherwise occupy is absent here,
// replaced by a `venueId` the response mapper resolves afterward. Budget and
// packing are absent entirely: both are arithmetic over numbers this file
// already has once the rest is resolved, and letting a model independently
// guess a breakdown risks lines that don't actually sum to the total.
// ---------------------------------------------------------------------------

export interface ModelActivity {
  timeSlot: string
  venueId: string
  title: string
  description: string
  startTime: string
  durationMinutes: number
  estimatedCost: number
}

export interface ModelRestaurant {
  mealType: string
  venueId: string
}

export interface ModelDay {
  dayNumber: number
  summary: string
  activities: ModelActivity[]
  restaurants: ModelRestaurant[]
}

export interface ModelTransport {
  mode: string
  provider: string | null
  fromLocation: string
  toLocation: string
  durationMinutes: number
  cost: number
  notes: string | null
  dayNumber: number | null
}

export interface ModelItinerary {
  title: string
  summary: string
  days: ModelDay[]
  hotelVenueId: string | null
  transportation: ModelTransport[]
  warnings: string[]
}

// ---------------------------------------------------------------------------
// Entry check + candidate selection
// ---------------------------------------------------------------------------

/**
 * Whether there is enough real data to ground a real generation at all.
 *
 * Restaurants and hotels are allowed to come up empty — the model can plan
 * around a gap in either. Attractions cannot: they are the backbone of the
 * itinerary, and with none, letting a model invent some to fill the day
 * would fail this project's one non-negotiable rule.
 */
export function hasGroundingData(sourced: SourcedContext | null | undefined): boolean {
  return Boolean(sourced && sourced.attractions.length > 0)
}

export interface Candidates {
  attractionsById: Map<string, SourcedVenue>
  restaurantsById: Map<string, SourcedVenue>
  hotelsById: Map<string, SourcedVenue>
}

/**
 * Assigns short, synthetic reference ids ("a1", "a2", …) rather than keying
 * on the venue's own real id (an OpenTripMap xid like "N5457844732").
 *
 * Found empirically, not from any documented limit: a live Gemini request
 * with a *single* real xid as an enum value succeeds, but two or more real
 * xids together in the same enum reliably return `400 Request contains an
 * invalid argument` — reproduced by bisection down to the exact enum
 * entries, ruling out prompt size, day count, and candidate volume (see
 * CLAUDE.md's Phase 4 notes for the full trail). The cause sits somewhere in
 * Gemini's schema compiler and isn't something this app can fix; a short
 * synthetic token sidesteps it entirely. Applied for every provider, not
 * just Gemini — OpenAI's own request never got to a live full-schema test
 * (its account has no billing), so there's no evidence it's immune to the
 * same class of issue, and a synthetic id costs nothing OpenAI cares about.
 */
function assignRefIds(venues: SourcedVenue[], prefix: string): Map<string, SourcedVenue> {
  const map = new Map<string, SourcedVenue>()
  venues.forEach((venue, index) => map.set(`${prefix}${index + 1}`, venue))
  return map
}

/** Trims the offered pool before it becomes part of a prompt and an enum —
 * every provider's places-service already sorts nearest/most-relevant first,
 * so a straight slice keeps the strongest candidates. */
export function selectCandidates(sourced: SourcedContext): Candidates {
  return {
    attractionsById: assignRefIds(
      sourced.attractions.slice(0, MAX_ATTRACTION_CANDIDATES),
      "a"
    ),
    restaurantsById: assignRefIds(
      sourced.restaurants.slice(0, MAX_RESTAURANT_CANDIDATES),
      "r"
    ),
    hotelsById: assignRefIds(sourced.hotels, "h"),
  }
}

// ---------------------------------------------------------------------------
// Prompt — identical regardless of which model answers it.
// ---------------------------------------------------------------------------

function venueLines(byId: Map<string, SourcedVenue>): string {
  if (byId.size === 0) return "(none available)"
  return [...byId.entries()]
    .map(
      ([refId, v]) =>
        `- id: ${refId} | name: "${v.name}" | kinds: ${v.kinds.join(",") || "unknown"} | at: ${v.latitude.toFixed(3)},${v.longitude.toFixed(3)}`
    )
    .join("\n")
}

function weatherLines(sourced: SourcedContext, startDate: string, dayCount: number): string {
  const lines: string[] = []
  for (let i = 0; i < dayCount; i += 1) {
    const date = addDays(startDate, i)
    const w = sourced.weatherByDate[date]
    lines.push(
      w
        ? `- ${date}: ${w.condition}${w.precipitationChance !== null ? ` (${w.precipitationChance}% chance of precipitation)` : ""}, high ${w.tempHighC ?? "?"}°C, low ${w.tempLowC ?? "?"}°C`
        : `- ${date}: no forecast available yet (beyond the forecast horizon)`
    )
  }
  return lines.join("\n")
}

/** The traveller's flights and the time each affected day leaves free, or "" without flights. */
function flightLines(request: ItineraryRequest, dayCount: number): string {
  const flights = request.flights ?? []
  if (flights.length === 0) return ""
  const lines: string[] = []
  const inbound = inboundOf(flights)
  const outbound = outboundOf(flights)
  if (inbound) lines.push(`- Arriving: ${flightLabel(inbound)}, lands ${inbound.local_date} at ${inbound.local_time.slice(0, 5)} local time`)
  if (outbound) lines.push(`- Leaving: ${flightLabel(outbound)}, departs ${outbound.local_date} at ${outbound.local_time.slice(0, 5)} local time`)
  for (let i = 0; i < dayCount; i += 1) {
    const window = dayWindow(addDays(request.startDate, i), flights)
    if (!window) continue
    lines.push(
      window.blocked
        ? `- Day ${i + 1}: schedule no activities and no meals (${window.note})`
        : `- Day ${i + 1}: ${window.note} Schedule activities and meals only inside that time, and fewer of them.`
    )
  }
  return `Flights (the traveller's own; times are the destination's clock):\n${lines.join("\n")}\n\n`
}

export function buildPrompt(
  request: ItineraryRequest,
  sourced: SourcedContext,
  dayCount: number,
  candidates: Candidates
): { system: string; user: string } {
  const activityTarget = ACTIVITIES_PER_DAY[request.travelStyle] ?? 3

  const system = [
    "You plan real travel itineraries for Voyagr, a trip-planning app.",
    "You arrange already-verified real places into a day-by-day schedule and write the prose that introduces each one.",
    "You must never invent a place. Every activity and restaurant you schedule references a venue by its exact id from the candidate list you are given — never a name, never a place not in that list.",
    "Do not repeat the same venue anywhere in the trip.",
    "Write in a warm, specific, confident travel-guide voice. Avoid starting every activity title with the same word.",
    "Each candidate's \"at\" is its latitude,longitude. Keep each day's activities and meals close together, so a day doesn't criss-cross the city; the app orders stops within each part of the day by distance.",
    "Do not put anything about the weather in \"warnings\": the app writes weather warnings itself from the forecast. A day's condition is the worst seen at any point that day, so judge how wet a day is by its precipitation chance, not its label.",
    "A venue's \"kinds\" are its real categories (from OpenStreetMap). Ground your description in what the kinds actually say the place is — do not claim something about it that its kinds don't support.",
  ].join(" ")

  const user = `
Destination: ${sourced.resolvedName}${request.startingCity ? ` (travelling from ${request.startingCity})` : ""}
Dates: ${request.startDate} to ${request.endDate} (${dayCount} day${dayCount === 1 ? "" : "s"})
Travellers: ${request.travelers}
Pace: ${request.travelStyle} — aim for about ${activityTarget} activities per day
Interests: ${request.interests.join(", ") || "no particular preference"}
Accommodation style: ${request.accommodation}
Getting around: ${request.transportation}
${request.budget ? `Budget: ${request.budget} ${request.currency} total` : "No budget given — plan and price reasonably for the destination"}
${request.notes ? `Traveller notes: ${request.notes}` : ""}

${flightLines(request, dayCount)}Known weather:
${weatherLines(sourced, request.startDate, dayCount)}

Candidate activities/attractions (schedule only from this list, by id):
${venueLines(candidates.attractionsById)}

Candidate restaurants (schedule only from this list, by id):
${venueLines(candidates.restaurantsById)}

Candidate places to stay (choose the one best suited to the accommodation style and budget, by id — or null if none fit):
${venueLines(candidates.hotelsById)}

Produce exactly ${dayCount} day${dayCount === 1 ? "" : "s"}, numbered sequentially from 1. If a candidate list above is short, it is fine to leave a day lighter or a meal unscheduled rather than repeat a venue.
`.trim()

  return { system, user }
}

// ---------------------------------------------------------------------------
// Response mapping — the boundary where the model's arrangement/prose is
// combined with the real data it was never trusted to reproduce itself.
// ---------------------------------------------------------------------------

function mapWeather(sourced: SourcedContext, date: string): GeneratedWeather {
  const real = sourced.weatherByDate[date]
  if (real) {
    return {
      source: "open-meteo",
      condition: real.condition,
      tempHighC: real.tempHighC,
      tempLowC: real.tempLowC,
      precipitationChance: real.precipitationChance,
      windKph: real.windKph,
      humidity: real.humidity,
      sunrise: real.sunrise,
      sunset: real.sunset,
    }
  }
  // Past the forecast horizon: said plainly rather than modelled, since these
  // providers, unlike the mock, have no per-destination climate catalogue to
  // fall back on, and inventing one only to fill this gap isn't worth adding.
  return {
    source: "unavailable",
    condition: "Forecast not yet available",
    tempHighC: null,
    tempLowC: null,
    precipitationChance: null,
    windKph: null,
    humidity: null,
    sunrise: null,
    sunset: null,
  }
}

/** A stay with no real listing behind it — same honest fallback the mock
 * uses, reimplemented locally rather than imported so no provider reaches
 * into another provider's internals; see pricing.ts for the one piece that
 * genuinely needed to be shared (so the numbers can't drift apart). */
function fallbackHotel(request: ItineraryRequest, nights: number): GeneratedHotel {
  const { profile } = resolveDestination(request.destination)
  const pricePerNight = round(profile.dailyCostIndex * accommodationMultiplier(request))
  return {
    source: "mock",
    name: `Example ${ACCOMMODATION_NOUN[request.accommodation] ?? "stay"} in ${profile.city || request.destination}`,
    address: null,
    checkInDate: request.startDate,
    checkOutDate: request.endDate,
    nights,
    pricePerNight,
    totalCost: pricePerNight * nights,
    rating: null,
    amenities: [],
    lat: profile.lat,
    lng: profile.lng,
    isPrimary: true,
  }
}

function mapHotel(
  model: ModelItinerary,
  request: ItineraryRequest,
  hotelsById: Map<string, SourcedVenue>,
  nights: number
): GeneratedHotel {
  const venue = model.hotelVenueId ? hotelsById.get(model.hotelVenueId) : undefined
  if (!venue) return fallbackHotel(request, nights)

  const pricePerNight = round(
    resolveDestination(request.destination).profile.dailyCostIndex *
      accommodationMultiplier(request)
  )
  return {
    source: "opentripmap",
    name: venue.name,
    // A listing has a point, not a postal address — see the identical
    // reasoning on the mock's own buildHotelFromVenue.
    address: null,
    checkInDate: request.startDate,
    checkOutDate: request.endDate,
    nights,
    pricePerNight,
    totalCost: pricePerNight * nights,
    rating: null,
    amenities: [],
    lat: venue.latitude,
    lng: venue.longitude,
    isPrimary: true,
  }
}

/** Limits the response schema used to enforce, now enforced here (see `normalizeModelItinerary`). */
export const MAX_ACTIVITIES_PER_DAY = 5
export const MAX_RESTAURANTS_PER_DAY = 3
const DURATION_RANGE = { min: 15, max: 480, fallback: 90 } as const
const TRANSPORT_MINUTES_MAX = 1440

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

/**
 * Bring a model response into the shape the schema used to guarantee before
 * any of it is used: exactly `dayCount` days (extra days dropped, missing ones
 * added empty with a warning), at most 5 activities and 3 restaurants a day,
 * durations within 15-480 minutes, and no negative or non-numeric cost or
 * travel time. Gemini's schema can't carry these any more (a schema with
 * them was refused as too complex to serve), and the OpenAI schema still
 * does, so for it this is a no-op. `startTime` isn't checked here: the route
 * planner re-times any stop whose time doesn't parse or doesn't fit its slot.
 */
export function normalizeModelItinerary(
  model: ModelItinerary,
  dayCount: number
): { model: ModelItinerary; warnings: string[] } {
  const warnings: string[] = []
  const days: ModelDay[] = []
  for (let i = 0; i < dayCount; i += 1) {
    const day = model.days[i]
    if (!day) {
      warnings.push(`Day ${i + 1} came back without a plan, so it has been left open for you to fill in.`)
      days.push({ dayNumber: i + 1, summary: "", activities: [], restaurants: [] })
      continue
    }
    days.push({
      ...day,
      dayNumber: i + 1,
      activities: day.activities.slice(0, MAX_ACTIVITIES_PER_DAY).map((a) => ({
        ...a,
        durationMinutes: Math.round(
          Math.min(
            DURATION_RANGE.max,
            Math.max(DURATION_RANGE.min, finiteOr(a.durationMinutes, DURATION_RANGE.fallback))
          )
        ),
        estimatedCost: Math.max(0, finiteOr(a.estimatedCost, 0)),
      })),
      restaurants: day.restaurants.slice(0, MAX_RESTAURANTS_PER_DAY),
    })
  }
  const transportation = model.transportation.map((t) => ({
    ...t,
    durationMinutes: Math.round(Math.min(TRANSPORT_MINUTES_MAX, Math.max(0, finiteOr(t.durationMinutes, 0)))),
    cost: Math.max(0, finiteOr(t.cost, 0)),
    dayNumber: t.dayNumber !== null && Number.isInteger(t.dayNumber) ? t.dayNumber : null,
  }))
  return { model: { ...model, days, transportation }, warnings }
}

function mapDay(
  modelDay: ModelDay,
  dayIndex: number,
  request: ItineraryRequest,
  sourced: SourcedContext,
  attractionsById: Map<string, SourcedVenue>,
  restaurantsById: Map<string, SourcedVenue>,
  originPoint: { lat: number; lng: number },
  dayStart: { lat: number; lng: number },
  warnings: string[]
): GeneratedDay {
  // The array's own position is the source of truth for numbering and
  // dating — never the model's self-reported `dayNumber`, which the schema
  // bounds but does not guarantee is unique or in order.
  const dayNumber = dayIndex + 1
  const date = addDays(request.startDate, dayIndex)

  // Resolve each activity against its real venue first...
  const resolved: (Omit<GeneratedActivity, "travelTimeMinutes" | "walkingDistanceKm"> & {
    timeSlot: GeneratedActivity["timeSlot"]
  })[] = []
  for (const a of modelDay.activities) {
    const venue = attractionsById.get(a.venueId)
    if (!venue) {
      // Strict/schema-enum mode should make this unreachable; kept as a hard
      // backstop rather than trusting that guarantee absolutely — the same
      // instinct that drives every `if (!row) throw` elsewhere in this app.
      warnings.push(`Dropped an activity referencing an unknown venue on day ${dayNumber}.`)
      continue
    }
    resolved.push({
      timeSlot: (TIME_SLOTS as readonly string[]).includes(a.timeSlot)
        ? (a.timeSlot as GeneratedActivity["timeSlot"])
        : "morning",
      title: a.title,
      description: a.description,
      locationName: venue.name,
      lat: venue.latitude,
      lng: venue.longitude,
      startTime: a.startTime,
      durationMinutes: a.durationMinutes,
      estimatedCost: Math.max(0, a.estimatedCost),
      category: venue.kinds[0] ?? "interesting_places",
    })
  }

  // ...then order them by distance within each slot, starting from the stay,
  // and re-time any stop whose time no longer leaves room to get there. Legs
  // are measured in that final order, so the stored distances match the day.
  const window = dayWindow(date, request.flights ?? [])
  const activities: GeneratedActivity[] = planDayRoute(resolved, {
    start: dayStart,
    transport: request.transportation,
    earliest: window?.earliest ?? null,
  }).map(({ item, startTime, leg }) => ({
    ...item,
    startTime,
    travelTimeMinutes: leg?.minutes ?? 0,
    walkingDistanceKm: leg?.km ?? 0,
  }))

  const restaurants: GeneratedRestaurant[] = []
  for (const r of modelDay.restaurants) {
    const venue = restaurantsById.get(r.venueId)
    if (!venue) {
      warnings.push(`Dropped a restaurant referencing an unknown venue on day ${dayNumber}.`)
      continue
    }
    restaurants.push({
      mealType: (MEAL_TYPES as readonly string[]).includes(r.mealType)
        ? (r.mealType as GeneratedRestaurant["mealType"])
        : "lunch",
      name: venue.name,
      cuisine: venue.kinds.includes("cafes") ? "Café" : "Local",
      // Same as the mock provider's identical fix: nothing sourced here
      // prices these venues, so a "$"–"$$$" reads as a claim nobody made.
      rating: null,
      priceLevel: null,
      distanceKm: round(
        haversineKm(originPoint, { lat: venue.latitude, lng: venue.longitude }),
        1
      ),
      // No provider sources real hours; a per-meal guess here was shown as fact.
      openingHours: null,
      lat: venue.latitude,
      lng: venue.longitude,
    })
  }

  return {
    dayNumber,
    date,
    summary: modelDay.summary,
    estimatedCost: dayCostFromActivities(activities.map((a) => a.estimatedCost)),
    activities,
    restaurants,
    weather: mapWeather(sourced, date),
  }
}

function mapTransport(model: ModelTransport[], dayCount: number): GeneratedTransport[] {
  return model.map((t) => ({
    mode: (TRANSPORT_MODES as readonly string[]).includes(t.mode)
      ? (t.mode as GeneratedTransport["mode"])
      : "walk",
    provider: t.provider,
    fromLocation: t.fromLocation,
    toLocation: t.toLocation,
    durationMinutes: Math.max(0, t.durationMinutes),
    cost: Math.max(0, t.cost),
    notes: t.notes,
    dayNumber:
      t.dayNumber !== null && t.dayNumber >= 1 && t.dayNumber <= dayCount ? t.dayNumber : null,
  }))
}

/**
 * The budget breakdown, computed from what was actually planned rather than
 * asked of the model — a set of numbers a model produces independently has
 * no guarantee of summing to the total it was also asked for, and this app
 * already has the real figures once the rest of the itinerary is resolved.
 */
function buildBudget(
  request: ItineraryRequest,
  days: GeneratedDay[],
  hotel: GeneratedHotel,
  transportation: GeneratedTransport[]
): { lines: { category: BudgetCategory; plannedAmount: number }[]; warning: string | null } {
  // Shared with the chat's post-edit resync, so the two can never disagree.
  const { lines, isTight } = planBudgetLines({
    budget: request.budget,
    hotelTotal: hotel.totalCost,
    transportTotal: transportation.reduce((sum, t) => sum + t.cost, 0),
    activityTotal: days.reduce((sum, d) => sum + d.estimatedCost, 0),
  })
  return {
    lines,
    warning: isTight
      ? "Your budget is tight for this destination and length — the plan leans on free activities and cheaper meals."
      : null,
  }
}

const PACKING_BASE: { category: string; items: string[] }[] = [
  { category: "Documents", items: ["Passport / ID", "Travel insurance details", "Booking confirmations"] },
  { category: "Essentials", items: ["Phone charger", "Toiletries", "Medication"] },
  { category: "Clothing", items: ["Comfortable walking shoes", "A layer for the evening"] },
]

function buildPacking(
  days: GeneratedDay[],
  interests: ItineraryRequest["interests"]
): { category: string; item: string }[] {
  const items = PACKING_BASE.flatMap((g) => g.items.map((item) => ({ category: g.category, item })))
  const anyWet = days.some((d) => (d.weather.precipitationChance ?? 0) >= 50)
  const anyHot = days.some((d) => (d.weather.tempHighC ?? -Infinity) >= 28)
  const anyCold = days.some((d) => (d.weather.tempLowC ?? Infinity) <= 8)
  if (anyWet) items.push({ category: "Weather", item: "Compact umbrella" })
  if (anyHot) items.push({ category: "Weather", item: "Sun hat" })
  if (anyCold) items.push({ category: "Weather", item: "Warm coat" })
  if (interests.includes("beaches")) items.push({ category: "Activities", item: "Swimwear" })
  if (interests.includes("adventure")) items.push({ category: "Activities", item: "Daypack" })
  return items
}

/**
 * The one function every provider calls once it has a parsed `ModelItinerary`
 * back from its own API — turns the model's arrangement/prose into the real
 * `GeneratedItinerary` the rest of the app expects, resolving every venue
 * reference against real data along the way.
 */
export function assembleItinerary(args: {
  model: ModelItinerary
  request: ItineraryRequest
  sourced: SourcedContext
  dayCount: number
  nights: number
  candidates: Candidates
  providerId: string
}): GeneratedItinerary {
  const { request, sourced, dayCount, nights, candidates, providerId } = args
  const normalized = normalizeModelItinerary(args.model, dayCount)
  const model = normalized.model
  // Weather claims are the forecast's to make, not the model's.
  const tripDates = Array.from({ length: dayCount }, (_, i) => addDays(request.startDate, i))
  const warnings: string[] = [
    ...reconcileWeatherWarnings(model.warnings, sourced.weatherByDate, tripDates),
    ...normalized.warnings,
  ]
  const originPoint = { lat: sourced.latitude, lng: sourced.longitude }

  // The stay is each day's starting point when it's a real listing; an example
  // stay has no real location, so the day starts from the city centre instead.
  const hotel = mapHotel(model, request, candidates.hotelsById, nights)
  const dayStart = hotel.source === "mock" ? originPoint : { lat: hotel.lat, lng: hotel.lng }

  const days = model.days.map((day, index) =>
    mapDay(
      day,
      index,
      request,
      sourced,
      candidates.attractionsById,
      candidates.restaurantsById,
      originPoint,
      dayStart,
      warnings
    )
  )

  if (hotel.source === "mock") {
    warnings.push(
      "We couldn't find a listed place to stay here, so the suggested hotel is an example to budget against rather than a real one."
    )
  }

  const transportation = mapTransport(model.transportation, dayCount)
  const { lines: budget, warning: budgetWarning } = buildBudget(
    request,
    days,
    hotel,
    transportation
  )
  if (budgetWarning) warnings.push(budgetWarning)

  return {
    title: model.title,
    summary: model.summary,
    days,
    hotels: [hotel],
    transportation,
    budget,
    packing: buildPacking(days, request.interests),
    providerId,
    warnings,
  }
}
