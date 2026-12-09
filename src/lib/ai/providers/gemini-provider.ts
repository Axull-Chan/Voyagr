import { AiGenerationError, type AiProvider, type GenerateOptions } from "@/lib/ai/provider"
import {
  assignItemRefIds,
  buildChatPrompt,
  resolveChatOperations,
  type ItemRefs,
  type ModelChatResponse,
} from "@/lib/ai/providers/chat-edit-shared"
import { mockAiProvider } from "@/lib/ai/providers/mock-provider"
import {
  assembleItinerary,
  buildPrompt,
  hasGroundingData,
  selectCandidates,
  type Candidates,
  type ModelItinerary,
} from "@/lib/ai/providers/venue-grounded"
import type {
  ChatEditRequest,
  ChatEditResult,
  GeneratedItinerary,
  ItineraryRequest,
} from "@/lib/ai/types"
import { MEAL_TYPES, TIME_SLOTS, TRANSPORT_MODES, tripDurationDays } from "@/lib/trips/trip-domain"
import { isIntegrationError } from "@/integrations/core/errors"
import { createStructuredResponse, isGeminiConfigured } from "@/integrations/gemini/generate"

/**
 * The real itinerary generator — Gemini's `generateContent` with a
 * schema-controlled response.
 *
 * Same guarantee as `openai-provider.ts`, same shared mapping logic in
 * `venue-grounded.ts` — every venue reference is constrained to an `enum` of
 * the real candidate ids, so the model cannot reference a place that doesn't
 * exist. The only thing genuinely specific to this file is `buildSchema`'s
 * dialect: Gemini's `responseSchema` is a subset of the OpenAPI 3.0 Schema
 * Object, which expresses "this field may be null" with a separate
 * `nullable: true` flag on a single scalar `type`, not JSON Schema's
 * `type: [x, "null"]` array form OpenAI's schema uses for the same thing.
 * Copying the OpenAI schema verbatim would silently mistype every nullable
 * field here.
 *
 * `additionalProperties` is also absent on purpose, not an oversight — a live
 * request with it present failed with `Unknown name "additionalProperties"...
 * Cannot find field`, so Gemini's subset doesn't include that keyword at all.
 * Harmless to drop: `required` plus an exhaustive `properties` list is what
 * actually constrains valid data, and the mapping code in `venue-grounded.ts`
 * only ever reads named fields, so a stray extra key would just be ignored,
 * not trusted.
 *
 * **Only `enum`s constrain values here** (Dec 2026). Gemini compiles the schema
 * into a state machine for constrained decoding, and newer models refuse one
 * that is too large: `gemini-3.8-flash` answered 400 "The specified schema
 * produces a constraint that has too many states for serving" for this schema
 * when it also fixed the day count (`minItems = maxItems = dayCount`, which
 * unrolls the whole day object once per day), capped activities/restaurants,
 * matched `startTime` against a regex and bounded every number. Those rules now
 * live in `normalizeModelItinerary` (venue-grounded.ts) and
 * `resolveChatOperations`; the venue enums stay, since they are what keeps the
 * model from naming a place that doesn't exist.
 */

export function buildSchema(
  attractionIds: string[],
  restaurantIds: string[],
  hotelIds: string[]
) {
  const activityIdSchema =
    attractionIds.length > 0
      ? { type: "string", enum: attractionIds }
      : { type: "string" } // hasGroundingData should make this branch unreachable in practice.

  return {
    type: "object",
    required: ["title", "summary", "days", "hotelVenueId", "transportation", "warnings"],
    properties: {
      title: { type: "string" },
      summary: { type: "string" },
      days: {
        type: "array",
        items: {
          type: "object",
          required: ["dayNumber", "summary", "activities", "restaurants"],
          properties: {
            dayNumber: { type: "integer" },
            summary: { type: "string" },
            activities: {
              type: "array",
              items: {
                type: "object",
                required: [
                  "timeSlot",
                  "venueId",
                  "title",
                  "description",
                  "startTime",
                  "durationMinutes",
                  "estimatedCost",
                ],
                properties: {
                  timeSlot: { type: "string", enum: [...TIME_SLOTS] },
                  venueId: activityIdSchema,
                  title: { type: "string" },
                  description: { type: "string" },
                  startTime: { type: "string" },
                  durationMinutes: { type: "integer" },
                  estimatedCost: { type: "number" },
                },
              },
            },
            restaurants: {
              type: "array",
              items: {
                type: "object",
                required: ["mealType", "venueId"],
                properties: {
                  mealType: { type: "string", enum: [...MEAL_TYPES] },
                  venueId:
                    restaurantIds.length > 0
                      ? { type: "string", enum: restaurantIds }
                      : { type: "string" },
                },
              },
            },
          },
        },
      },
      hotelVenueId:
        hotelIds.length > 0
          ? { type: "string", enum: hotelIds, nullable: true }
          : { type: "string", nullable: true },
      transportation: {
        type: "array",
        items: {
          type: "object",
          required: [
            "mode",
            "provider",
            "fromLocation",
            "toLocation",
            "durationMinutes",
            "cost",
            "notes",
            "dayNumber",
          ],
          properties: {
            mode: { type: "string", enum: [...TRANSPORT_MODES] },
            provider: { type: "string", nullable: true },
            fromLocation: { type: "string" },
            toLocation: { type: "string" },
            durationMinutes: { type: "integer" },
            cost: { type: "number" },
            notes: { type: "string", nullable: true },
            dayNumber: { type: "integer", nullable: true },
          },
        },
      },
      warnings: { type: "array", items: { type: "string" } },
    },
  } as const
}

/**
 * Schema for one chat-edit turn (Phase 9). Same dialect rules as `buildSchema`
 * above (`nullable: true`, no `additionalProperties`) — every field is
 * `nullable` because only a subset applies to any given `kind`, and Gemini's
 * schema (unlike JSON Schema's `oneOf`) has no per-variant required set.
 * `venueRef`/`itemRef` enums are built from the same short synthetic tokens
 * `selectCandidates`/`assignItemRefIds` already produce — never a real id,
 * for the reason documented on `assignItemRefIds`.
 */
export function buildChatSchema(candidates: Candidates, itemRefs: ItemRefs) {
  const venueRefs = [...candidates.attractionsById.keys(), ...candidates.restaurantsById.keys()]
  const itemRefIds = [...itemRefs.activitiesByRef.keys(), ...itemRefs.restaurantsByRef.keys()]

  return {
    type: "object",
    required: ["reply", "operations"],
    properties: {
      reply: { type: "string" },
      operations: {
        type: "array",
        items: {
          type: "object",
          required: [
            "kind",
            "dayNumber",
            "timeSlot",
            "mealType",
            "venueRef",
            "itemRef",
            "toDayNumber",
            "toTimeSlot",
            "title",
            "description",
            "startTime",
            "durationMinutes",
            "estimatedCost",
            "summary",
          ],
          properties: {
            kind: {
              type: "string",
              enum: [
                "add_activity",
                "remove_activity",
                "move_activity",
                "add_restaurant",
                "remove_restaurant",
                "reword_day_summary",
                "none",
              ],
            },
            dayNumber: { type: "integer", nullable: true },
            timeSlot: { type: "string", nullable: true, enum: [...TIME_SLOTS] },
            mealType: { type: "string", nullable: true, enum: [...MEAL_TYPES] },
            venueRef:
              venueRefs.length > 0
                ? { type: "string", nullable: true, enum: venueRefs }
                : { type: "string", nullable: true },
            itemRef:
              itemRefIds.length > 0
                ? { type: "string", nullable: true, enum: itemRefIds }
                : { type: "string", nullable: true },
            toDayNumber: { type: "integer", nullable: true },
            toTimeSlot: { type: "string", nullable: true, enum: [...TIME_SLOTS] },
            title: { type: "string", nullable: true },
            description: { type: "string", nullable: true },
            startTime: { type: "string", nullable: true },
            durationMinutes: { type: "integer", nullable: true },
            estimatedCost: { type: "number", nullable: true },
            summary: { type: "string", nullable: true },
          },
        },
      },
    },
  } as const
}

export class GeminiProvider implements AiProvider {
  readonly id = "gemini" as const
  readonly label = "Gemini"

  get isConfigured(): boolean {
    return isGeminiConfigured()
  }

  async generateItinerary(
    request: ItineraryRequest,
    options?: GenerateOptions
  ): Promise<GeneratedItinerary> {
    const sourced = request.sourced

    if (!hasGroundingData(sourced)) {
      return mockAiProvider.generateItinerary(request, options)
    }
    const groundedContext = sourced!

    const dayCount = tripDurationDays(request.startDate, request.endDate)
    const nights = Math.max(dayCount - 1, 1)
    const candidates = selectCandidates(groundedContext)

    const schema = buildSchema(
      [...candidates.attractionsById.keys()],
      [...candidates.restaurantsById.keys()],
      [...candidates.hotelsById.keys()]
    )
    const { system, user } = buildPrompt(request, groundedContext, dayCount, candidates)

    let model: ModelItinerary
    try {
      const result = await createStructuredResponse<ModelItinerary>({
        system,
        user,
        schema,
        signal: options?.signal,
      })
      model = result.data
    } catch (error) {
      if (isIntegrationError(error)) {
        throw new AiGenerationError(
          this.id,
          error.kind === "rate_limited"
            ? "Gemini is rate-limiting us right now — try generating again in a moment."
            : "We couldn't reach Gemini to build your itinerary.",
          error
        )
      }
      throw error
    }

    return assembleItinerary({
      model,
      request,
      sourced: groundedContext,
      dayCount,
      nights,
      candidates,
      providerId: this.id,
    })
  }

  async proposeItineraryEdit(
    request: ChatEditRequest,
    options?: GenerateOptions
  ): Promise<ChatEditResult> {
    // Unlike generateItinerary, an empty/missing sourced context does not
    // fall back to the mock — remove/move/reword operations need no
    // grounding at all, so an empty candidate pool just means the prompt
    // instructs the model to skip add operations this turn, not that the
    // whole feature is unavailable.
    const candidates: Candidates = request.sourced
      ? selectCandidates(request.sourced)
      : { attractionsById: new Map(), restaurantsById: new Map(), hotelsById: new Map() }
    const itemRefs = assignItemRefIds(request.itinerary)
    const dayCount = request.itinerary.days.length

    const schema = buildChatSchema(candidates, itemRefs)
    const { system, user } = buildChatPrompt(request, candidates, itemRefs)

    let model: ModelChatResponse
    try {
      const result = await createStructuredResponse<ModelChatResponse>({
        system,
        user,
        schema,
        signal: options?.signal,
      })
      model = result.data
    } catch (error) {
      if (isIntegrationError(error)) {
        throw new AiGenerationError(
          this.id,
          error.kind === "rate_limited"
            ? "Gemini is rate-limiting us right now — try again in a moment."
            : "We couldn't reach Gemini to look at your itinerary.",
          error
        )
      }
      throw error
    }

    const { reply, operations, warnings } = resolveChatOperations(model, candidates, itemRefs, dayCount)
    return { reply, operations, providerId: this.id, warnings }
  }
}

export const geminiProvider: AiProvider = new GeminiProvider()
