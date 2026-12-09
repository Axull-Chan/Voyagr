import type { Candidates } from "@/lib/ai/providers/venue-grounded"
import type {
  ChatBudgetFacts,
  ChatEditRequest,
  ChatForecast,
  ChatItineraryActivity,
  ChatItineraryDay,
  ChatItineraryRestaurant,
  ChatItinerarySnapshot,
  ChatOperation,
  SourcedVenue,
} from "@/lib/ai/types"
import { MEAL_TYPES, TIME_SLOTS } from "@/lib/trips/trip-domain"
import { legModeLabel, type LegMode } from "@/lib/trips/feasibility"
import { MAX_FORECAST_OFFSET_DAYS } from "@/integrations/openmeteo/weather"

/**
 * Shared between every "real model, grounded in real venues" provider that
 * proposes a chat edit — gemini and openai so far, the same pairing
 * `venue-grounded.ts` already serves for full-itinerary generation. Only
 * imports that file's existing exports; nothing here is added to it and no
 * existing caller there changes.
 */

// ---------------------------------------------------------------------------
// Synthetic ids for *existing* activities/restaurants a remove/move op might
// target — the same fix CLAUDE.md's Phase 4 already had to apply to venue
// ids (Gemini reliably 400s once a JSON-schema enum contains 2+ real, opaque
// ids together). A trip's real activity/restaurant UUIDs are exactly that
// shape, so this applies the fix pre-emptively rather than rediscovering the
// same bug against a different id.
// ---------------------------------------------------------------------------

export interface ItemRefs {
  activitiesByRef: Map<string, ChatItineraryActivity>
  restaurantsByRef: Map<string, ChatItineraryRestaurant>
}

function assignItemRefs<T>(items: T[], prefix: string): Map<string, T> {
  const map = new Map<string, T>()
  items.forEach((item, index) => map.set(`${prefix}${index + 1}`, item))
  return map
}

export function assignItemRefIds(snapshot: ChatItinerarySnapshot): ItemRefs {
  return {
    activitiesByRef: assignItemRefs(snapshot.activities, "act"),
    restaurantsByRef: assignItemRefs(snapshot.restaurants, "res"),
  }
}

// ---------------------------------------------------------------------------
// The shape every provider's model must produce.
//
// Deliberately thinner than `ChatOperation` — exactly the same split
// `ModelActivity`/`ModelRestaurant` use in venue-grounded.ts: the model picks
// *which* venue and writes prose about it, but never states a fact the venue
// itself already answers (name, coordinates, category, cuisine). Those are
// filled in by `resolveChatOperations` from the real `SourcedVenue`/existing
// row, never from this shape.
// ---------------------------------------------------------------------------

export type ModelChatOperationKind =
  | "add_activity"
  | "remove_activity"
  | "move_activity"
  | "add_restaurant"
  | "remove_restaurant"
  | "reword_day_summary"
  | "none"

export interface ModelChatOperation {
  kind: ModelChatOperationKind
  dayNumber: number | null
  timeSlot: string | null
  mealType: string | null
  /** A real venue's synthetic ref (add_activity → attractionsById,
   * add_restaurant → restaurantsById). */
  venueRef: string | null
  /** An existing item's synthetic ref (remove/move → activitiesByRef or
   * restaurantsByRef, depending on `kind`). */
  itemRef: string | null
  toDayNumber: number | null
  toTimeSlot: string | null
  title: string | null
  description: string | null
  startTime: string | null
  durationMinutes: number | null
  estimatedCost: number | null
  summary: string | null
}

export interface ModelChatResponse {
  reply: string
  operations: ModelChatOperation[]
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

function venueLines(byId: Map<string, SourcedVenue>): string {
  if (byId.size === 0) return "(none available)"
  return [...byId.entries()]
    .map(([refId, v]) => `- id: ${refId} | name: "${v.name}" | kinds: ${v.kinds.join(",") || "unknown"}`)
    .join("\n")
}

const money = (amount: number, currency: string) =>
  `${currency} ${amount.toLocaleString("en-GB", { maximumFractionDigits: 2 })}`

/** One line of weather a model may repeat — or, without a real forecast, a
 * plain "none available" with no numbers at all. */
export function forecastLine(forecast: ChatForecast): string {
  if (forecast.kind === "none") return "forecast: none available"
  const parts = [forecast.condition]
  if (forecast.lowC !== null && forecast.highC !== null) {
    parts.push(`${Math.round(forecast.lowC)}–${Math.round(forecast.highC)}°C`)
  } else if (forecast.highC !== null) {
    parts.push(`high ${Math.round(forecast.highC)}°C`)
  }
  if (forecast.precipitationChance !== null) parts.push(`${forecast.precipitationChance}% chance of rain`)
  if (forecast.windKph !== null) parts.push(`wind ${Math.round(forecast.windKph)} km/h`)
  if (forecast.severe) parts.push("SEVERE")
  const origin = forecast.origin === "live" ? "live" : "from when the trip was planned"
  return `forecast (${origin}): ${parts.join(", ")}`
}

const PACE_LABEL: Record<ChatItineraryDay["pace"], string> = {
  comfortable: "Comfortable",
  tight: "Tight",
  busy: "Busy",
  unknown: "not checked",
}

function dayHeading(day: ChatItineraryDay, currency: string): string {
  const parts = [
    `Day ${day.dayNumber}${day.date ? ` (${day.date})` : ""}`,
    forecastLine(day.forecast),
    `pace: ${PACE_LABEL[day.pace]}${day.paceProblems.length > 0 ? ` (${day.paceProblems.join("; ")})` : ""}`,
  ]
  if (day.dailyCost !== null) parts.push(`activities est. ${money(day.dailyCost, currency)}`)
  return `${parts.join(" · ")}\n  Summary: ${day.summary ?? "(no summary)"}`
}

function activityLine(a: ChatItineraryActivity, ref: string | undefined, currency: string): string {
  const when = `${a.timeSlot ?? "unscheduled"}${a.startTime ? ` ${a.startTime.slice(0, 5)}` : ""}`
  const details = [
    a.durationMinutes !== null ? `${a.durationMinutes} min` : null,
    a.estimatedCost !== null ? `est. ${money(a.estimatedCost, currency)}` : null,
  ].filter(Boolean)
  const lines = [
    `  - id: ${ref} | ${when}${details.length > 0 ? `, ${details.join(", ")}` : ""} | "${a.title}"${a.locationName ? ` at ${a.locationName}` : ""}${a.category ? ` [${a.category}]` : ""}`,
  ]
  if (a.legFromPrevious) {
    const how = legModeLabel(a.legFromPrevious.mode as LegMode)
    lines.push(`      getting there: est. ${a.legFromPrevious.km} km, ~${a.legFromPrevious.minutes} min ${how}`)
  }
  if (a.description) lines.push(`      about: ${a.description}`)
  return lines.join("\n")
}

function itineraryLines(snapshot: ChatItinerarySnapshot, itemRefs: ItemRefs): string {
  const activityRefById = new Map(
    [...itemRefs.activitiesByRef.entries()].map(([ref, a]) => [a.id, ref])
  )
  const restaurantRefById = new Map(
    [...itemRefs.restaurantsByRef.entries()].map(([ref, r]) => [r.id, ref])
  )

  return snapshot.days
    .map((day) => {
      const activities = snapshot.activities.filter((a) => a.dayNumber === day.dayNumber)
      const restaurants = snapshot.restaurants.filter((r) => r.dayNumber === day.dayNumber)
      const activityLines = activities
        .map((a) => activityLine(a, activityRefById.get(a.id), snapshot.currency))
        .join("\n")
      const restaurantLines = restaurants
        .map(
          (r) =>
            `  - id: ${restaurantRefById.get(r.id)} | ${r.mealType ?? "meal"} | "${r.name}"${r.cuisine ? ` (${r.cuisine})` : ""} | hours: ${r.hours ?? "unknown"}`
        )
        .join("\n")
      return [
        dayHeading(day, snapshot.currency),
        activities.length > 0 ? activityLines : "  (no activities)",
        restaurants.length > 0 ? restaurantLines : "  (no restaurants)",
      ].join("\n")
    })
    .join("\n\n")
}

/** The Budget section's figures, worded so a model can repeat but not recompute them. */
export function budgetLines(budget: ChatBudgetFacts, currency: string): string {
  const lines = [
    `Budget (${currency}): ${budget.total !== null ? `trip budget ${money(budget.total, currency)}` : "no trip budget set"} · planned ${money(budget.plannedTotal, currency)} · spent ${money(budget.spent, currency)} · remaining ${budget.remaining !== null ? money(budget.remaining, currency) : "n/a"}`,
  ]
  if (budget.unconvertedExpenseCount > 0) {
    const n = budget.unconvertedExpenseCount
    lines.push(
      `  ${n} ${n === 1 ? "expense" : "expenses"} logged in another currency ${n === 1 ? "is" : "are"} NOT included in "spent" or "remaining" (the Budget section on the page converts ${n === 1 ? "it" : "them"}).`
    )
  }
  if (budget.plannedByCategory.length > 0) {
    lines.push(
      `  Planned by category: ${budget.plannedByCategory.map((c) => `${c.category} ${money(c.amount, currency)}`).join(", ")}`
    )
  }
  lines.push(`  Sum of activity cost estimates: est. ${money(budget.itineraryCost, currency)}`)
  return lines.join("\n")
}

/** "2026-12-27 09:59 UTC" — the deadline exactly as stored, in UTC, so nothing is re-zoned or guessed. */
function utcStamp(iso: string): string {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? iso : `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`
}

/**
 * One stay as the assistant sees it. A BOOKED stay states its reservation
 * facts exactly (confirmation, paid total, cancellation terms) and no "est."
 * rate; a planned stay keeps "est."; an example says it isn't real.
 */
export function stayLine(stay: ChatItinerarySnapshot["stays"][number], currency: string): string {
  const nights = stay.nights !== null ? `${stay.nights} nights` : null
  const b = stay.booking
  if (b) {
    const terms = !b.refundable
      ? "non-refundable"
      : b.refundableUntil
        ? `free cancellation until ${utcStamp(b.refundableUntil)}`
        : "refundable (no deadline given)"
    const parts = [
      b.test ? "TEST booking made in test mode (nothing was charged and no room is actually held; not a real reservation)" : "BOOKED reservation",
      b.confirmationCode ? `confirmation ${b.confirmationCode}` : "no confirmation code given",
      nights,
      b.total !== null ? `paid exactly ${money(b.total, b.currency)}` : "paid total not available",
      terms,
    ].filter(Boolean)
    return `Stay: ${stay.name} · ${parts.join(" · ")}`
  }
  const details = [nights, stay.pricePerNight !== null ? `est. ${money(stay.pricePerNight, currency)}/night` : null].filter(
    Boolean
  )
  return `Stay: ${stay.name}${stay.isExample ? " (an EXAMPLE stay for budgeting, not a real listing)" : " (planned, not booked)"}${details.length > 0 ? ` · ${details.join(" · ")}` : ""}`
}

/** Trip-level facts: who, when, how, the stay, transport and packing. */
export function tripFactLines(snapshot: ChatItinerarySnapshot): string {
  const { trip } = snapshot
  const lines = [
    `Trip: "${trip.title}" · ${trip.startDate && trip.endDate ? `${trip.startDate} to ${trip.endDate}` : "no dates set"} · ${snapshot.days.length} days · status ${trip.status}`,
    `Travellers: ${trip.travelers} · Style: ${trip.travelStyle ?? "not set"} · Interests: ${trip.interests.length > 0 ? trip.interests.join(", ") : "none given"} · Accommodation preference: ${trip.accommodation ?? "not set"} · Getting around: ${trip.transportation ?? "not set"}${trip.startingCity ? ` · Starting from: ${trip.startingCity}` : ""}`,
  ]
  if (trip.notes) lines.push(`Traveller's own notes (their words, not checked facts): "${trip.notes}"`)

  if (snapshot.stays.length === 0) {
    lines.push("Stay: none on the trip")
  } else {
    for (const stay of snapshot.stays) lines.push(stayLine(stay, snapshot.currency))
  }

  for (const f of snapshot.flights ?? []) {
    lines.push(
      `Flight (the traveller's own, entered by hand): ${f.direction === "inbound" ? "arriving" : "leaving"} · ${f.label} · ${f.direction === "inbound" ? "lands" : "departs"} ${f.date} at ${f.time} local time${f.bookingReference ? ` · booking reference ${f.bookingReference}` : ""}`
    )
  }
  for (const d of snapshot.flightDayNotes ?? []) lines.push(`Day ${d.dayNumber} and the flights: ${d.note}`)

  for (const leg of snapshot.transport) {
    lines.push(`Transport: ${leg.mode} from ${leg.from} to ${leg.to}${leg.departAt ? `, departs ${leg.departAt}` : ""}`)
  }
  lines.push(budgetLines(snapshot.budget, snapshot.currency))
  lines.push(`Packing list: ${snapshot.packing.checked} of ${snapshot.packing.total} items packed`)
  return lines.join("\n")
}

function historyLines(history: ChatEditRequest["history"]): string {
  if (history.length === 0) return "(no earlier messages)"
  return history
    .slice(-6)
    .map((turn) => `${turn.role === "user" ? "Traveller" : "Assistant"}: ${turn.content}`)
    .join("\n")
}

export const CHAT_EDIT_SYSTEM_PROMPT = [
  "You are Voyagr's trip assistant. A traveller is asking about, or asking you to change, an itinerary that already exists.",
  "You must never invent a place. If you propose adding an activity or a restaurant, it must reference a venue by its exact id from the candidate list you are given — never a name, never a place not in that list.",
  "If the candidate list for what they're asking about is empty, or nothing in it fits, propose no add operation and say so honestly in your reply rather than inventing one.",
  "You have no real price or rating data for restaurants or activities — never claim one option is cheaper, better-rated, or more authentic than another as a fact. You may say it's a different option.",
  "To move an activity, set toDayNumber and toTimeSlot (morning before 12:00, afternoon 12:00-17:00, evening from 17:00); set startTime only when the traveller asked for a specific time, and make it fall inside that slot. Leave startTime null otherwise - the app picks a time that fits the slot.",
  "Propose at most a few operations for one message — this is a small, reviewable edit, not a rewrite of the trip.",
  "If the message isn't a request to change anything (a question, small talk, unclear), answer it from the trip facts you are given and propose zero operations.",
  "Write short, warm, specific replies — a sentence or two, not a report.",
].join(" ")

/**
 * Rules for answering questions about the trip. The facts block is the whole
 * truth the assistant has; anything not in it is unknown, and is said to be.
 */
export const CHAT_GROUNDING_RULES = [
  "Answer questions about the trip ONLY from the trip facts and itinerary below. If something isn't there, say you don't have it — never estimate, assume or fill it in from general knowledge.",
  `Weather: use only a day's forecast line. 'forecast (live)' is today's forecast; 'from when the trip was planned' is an older reading — say so. If a day says 'forecast: none available', say there is no forecast for that day yet (forecasts cover roughly the next ${MAX_FORECAST_OFFSET_DAYS} days) and never describe typical or likely weather instead.`,
  "Money: repeat the budget figures exactly as written, in the trip currency. Say 'est.' for estimates. If some expenses are NOT included, say so whenever you quote spent or remaining. Never add, convert or recompute totals yourself.",
  "Never state opening hours, ticket prices, ratings, booking rules, neighbourhoods or distances that aren't written below. Restaurant hours marked 'typical meal hours' are not that restaurant's real hours; 'unknown' means unknown.",
  "A stay marked EXAMPLE is a placeholder for budgeting, not a real hotel. The traveller's own notes are their words, not facts you have checked.",
  "Flights: only the traveller's own flights listed below exist; never invent a flight, time or terminal. Don't add or move anything to a time a day's flight note leaves no room for.",
  "Hotel bookings: a stay is booked ONLY if its line says BOOKED reservation; any other stay is planned, not reserved — never call it booked. Quote a booked stay's confirmation code, paid total and cancellation terms exactly as written, and say a code is missing rather than inventing one.",
  "You cannot book, change or cancel a hotel reservation, and you must never say or imply that you did, will, or are about to. For booking a stay, send the traveller to 'Find a hotel' in the Where you're staying (Stays) panel; for changing or cancelling one, to that booking's Details page from the same panel. Cancellation refunds follow the hotel's terms, which only that page can act on.",
].join(" ")

/**
 * What Voyagr can do, so the assistant points to the right control instead of
 * pretending. Built from the app's real limits, not typed-in numbers.
 */
export function chatCapabilityGuide(limits: ChatEditRequest["dailyLimits"]): string {
  return [
    "What you can do directly: propose adding, removing or moving an activity; adding or removing a restaurant; or rewording a day's summary. Nothing changes until the traveller presses Apply on your proposal (or Discard).",
    "What needs the trip page's own controls — point the traveller to them, and never say you did it:",
    "'Adapt for weather' appears beside a day with a severe real forecast and moves outdoor stops to drier days.",
    "'Optimize pace' appears on a day marked Tight or Busy and re-spaces or moves stops.",
    "In the trip's '…' menu: Change dates (moves the whole trip, same length; logged expenses keep their dates), Edit budget, Rename, Duplicate, Download PDF, Export as JSON, Archive, Delete.",
    "Expenses are logged with 'Add expense' in the Budget section; packing items are added and ticked in the Packing section.",
    "Hotels are booked from the Stays panel ('Find a hotel'), and a booking is changed or cancelled from its Details page there; you can only point to it. Nobody can change a trip's destination or number of days after it is created, and Voyagr checks live prices and availability only for hotel rooms, never for activities or restaurants.",
    `Daily limits per traveller: ${limits.messagesPerDay} assistant messages and ${limits.tripsPerDay} new AI trip plans in any 24 hours; each message to you uses one.`,
  ].join(" ")
}

export function buildChatPrompt(
  request: ChatEditRequest,
  candidates: Candidates,
  itemRefs: ItemRefs
): { system: string; user: string } {
  const dayCount = request.itinerary.days.length

  const user = `
Destination: ${request.itinerary.destination}
Trip currency: ${request.itinerary.currency}
Day count: ${dayCount}

Trip facts:
${tripFactLines(request.itinerary)}

Current itinerary:
${itineraryLines(request.itinerary, itemRefs)}

Candidate activities/attractions you may add from (by id only):
${venueLines(candidates.attractionsById)}

Candidate restaurants you may add from (by id only):
${venueLines(candidates.restaurantsById)}

Recent conversation:
${historyLines(request.history)}

Traveller's new message: "${request.message}"
`.trim()

  const system = [
    CHAT_EDIT_SYSTEM_PROMPT,
    CHAT_GROUNDING_RULES,
    chatCapabilityGuide(request.dailyLimits),
  ].join("\n\n")
  return { system, user }
}

// ---------------------------------------------------------------------------
// Response mapping — the boundary where the model's choice combines with
// real data it was never trusted to state itself. Anything unresolvable is
// dropped with a warning, same `if (!x) { warnings.push(...); continue }`
// idiom `assembleItinerary` uses in venue-grounded.ts.
// ---------------------------------------------------------------------------

/** An `HH:MM` time from the model, or null when absent or malformed. */
function validStartTime(value: string | null): string | null {
  return /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value ?? "") ? (value as string) : null
}

function asTimeSlot(value: string | null): (typeof TIME_SLOTS)[number] {
  return (TIME_SLOTS as readonly string[]).includes(value ?? "")
    ? (value as (typeof TIME_SLOTS)[number])
    : "morning"
}

function asMealType(value: string | null): (typeof MEAL_TYPES)[number] {
  return (MEAL_TYPES as readonly string[]).includes(value ?? "")
    ? (value as (typeof MEAL_TYPES)[number])
    : "lunch"
}

/** At most this many edits are proposed in one chat turn. */
export const MAX_CHAT_OPERATIONS = 6

function inRange(value: number | null, dayCount: number): value is number {
  return value !== null && Number.isInteger(value) && value >= 1 && value <= dayCount
}

export function resolveChatOperations(
  model: ModelChatResponse,
  candidates: Candidates,
  itemRefs: ItemRefs,
  dayCount: number
): { reply: string; operations: ChatOperation[]; warnings: string[] } {
  const warnings: string[] = []
  const operations: ChatOperation[] = []

  // The cap the response schema used to carry (Gemini refused it as too complex).
  for (const op of model.operations.slice(0, MAX_CHAT_OPERATIONS)) {
    switch (op.kind) {
      case "add_activity": {
        const venue = op.venueRef ? candidates.attractionsById.get(op.venueRef) : undefined
        if (!venue || !inRange(op.dayNumber, dayCount)) {
          warnings.push("Dropped a proposed activity that referenced an unknown venue or day.")
          continue
        }
        operations.push({
          kind: "add_activity",
          dayNumber: op.dayNumber,
          timeSlot: asTimeSlot(op.timeSlot),
          title: op.title?.trim() || `Visit ${venue.name}`,
          description: op.description?.trim() ?? "",
          locationName: venue.name,
          lat: venue.latitude,
          lng: venue.longitude,
          // Null lets the app place it after what is already in the slot,
          // rather than every unspecified add landing at the same hour.
          startTime: validStartTime(op.startTime),
          durationMinutes: Math.min(480, Math.max(15, op.durationMinutes ?? 90)),
          estimatedCost: Math.max(0, op.estimatedCost ?? 0),
          category: venue.kinds[0] ?? "interesting_places",
        })
        break
      }
      case "add_restaurant": {
        const venue = op.venueRef ? candidates.restaurantsById.get(op.venueRef) : undefined
        if (!venue || !inRange(op.dayNumber, dayCount)) {
          warnings.push("Dropped a proposed restaurant that referenced an unknown venue or day.")
          continue
        }
        operations.push({
          kind: "add_restaurant",
          dayNumber: op.dayNumber,
          mealType: asMealType(op.mealType),
          name: venue.name,
          cuisine: venue.kinds.includes("cafes") ? "Café" : "Local",
          lat: venue.latitude,
          lng: venue.longitude,
        })
        break
      }
      case "remove_activity": {
        const item = op.itemRef ? itemRefs.activitiesByRef.get(op.itemRef) : undefined
        if (!item) {
          warnings.push("Dropped a proposed removal that referenced an activity no longer on the trip.")
          continue
        }
        operations.push({ kind: "remove_activity", activityId: item.id, label: item.title })
        break
      }
      case "remove_restaurant": {
        const item = op.itemRef ? itemRefs.restaurantsByRef.get(op.itemRef) : undefined
        if (!item) {
          warnings.push("Dropped a proposed removal that referenced a restaurant no longer on the trip.")
          continue
        }
        operations.push({ kind: "remove_restaurant", restaurantId: item.id, label: item.name })
        break
      }
      case "move_activity": {
        const item = op.itemRef ? itemRefs.activitiesByRef.get(op.itemRef) : undefined
        if (!item || !inRange(op.toDayNumber, dayCount)) {
          warnings.push("Dropped a proposed move that referenced an unknown activity or day.")
          continue
        }
        operations.push({
          kind: "move_activity",
          activityId: item.id,
          label: item.title,
          toDayNumber: op.toDayNumber,
          toTimeSlot: asTimeSlot(op.toTimeSlot),
          toStartTime: validStartTime(op.startTime),
        })
        break
      }
      case "reword_day_summary": {
        if (!inRange(op.dayNumber, dayCount) || !op.summary?.trim()) {
          warnings.push("Dropped a proposed day summary with no text or an unknown day.")
          continue
        }
        operations.push({ kind: "reword_day_summary", dayNumber: op.dayNumber, summary: op.summary.trim() })
        break
      }
      case "none":
        break
    }
  }

  return { reply: model.reply, operations, warnings }
}
