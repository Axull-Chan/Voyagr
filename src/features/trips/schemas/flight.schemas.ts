import { z } from "zod"

import { tripIdSchema } from "@/features/trips/schemas/trip-management.schemas"

/** An optional text field: trimmed, empty means "not given" (stored as null, never ""). */
function optionalText(max: number, message: string) {
  return z
    .string()
    .trim()
    .max(max, message)
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional()
    .transform((v) => v ?? null)
}

function isRealDate(value: string): boolean {
  const [y, m, d] = value.split("-").map(Number) as [number, number, number]
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
}

export const flightDirectionSchema = z.enum(["inbound", "outbound"])

/**
 * One flight as typed from a ticket. The date and time are the destination's
 * local clock: the arrival for an inbound flight, the departure for an
 * outbound one. Limits match the table's check constraints.
 */
export const saveFlightSchema = z.object({
  tripId: tripIdSchema,
  direction: flightDirectionSchema,
  airline: optionalText(80, "Keep the airline under 80 characters."),
  flightNumber: z
    .string()
    .trim()
    .toUpperCase()
    .max(12, "A flight number is at most 12 characters.")
    .regex(/^[A-Z0-9 -]*$/, "Use letters and digits only, like KL867.")
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional()
    .transform((v) => v ?? null),
  fromAirport: optionalText(80, "Keep the airport under 80 characters."),
  toAirport: optionalText(80, "Keep the airport under 80 characters."),
  bookingReference: optionalText(40, "Keep the booking reference under 40 characters."),
  localDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the date.")
    .refine(isRealDate, "Choose a real date."),
  localTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Enter the time, like 15:20."),
})

export type SaveFlightInput = z.input<typeof saveFlightSchema>
export type SaveFlightValues = z.output<typeof saveFlightSchema>

export const deleteFlightSchema = z.object({
  tripId: tripIdSchema,
  direction: flightDirectionSchema,
})

export type DeleteFlightInput = z.infer<typeof deleteFlightSchema>
