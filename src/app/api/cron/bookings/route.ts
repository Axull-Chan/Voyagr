import { NextResponse } from "next/server"

import { bookingConfig } from "@/lib/config/providers"
import { authorizeCronRequest } from "@/lib/bookings/cron-auth"
import { createServiceClient } from "@/lib/supabase/service"
import { reportBookingError } from "@/features/bookings/services/report-booking"
import { runBookingMaintenance } from "@/features/bookings/services/booking-maintenance"

/**
 * The scheduled booking job: re-checks bookings whose outcome is unknown,
 * repairs booked stays that didn't reach their trip, and clears guest details
 * past their retention date (see `booking-maintenance.ts`).
 *
 * Called every 10 minutes by Supabase pg_cron through pg_net
 * (`supabase/setup/booking-maintenance-cron.sql`) with
 * `Authorization: Bearer <CRON_SECRET>`. Anything else gets 401, and with no
 * secret configured the route answers 503 and does nothing. Excluded from the
 * auth middleware (no session, and it must run even if auth is unhealthy).
 *
 * pg_net doesn't wait for long, so the work has its own time budget: no new
 * provider call starts after ~45 s, inside this route's 60 s limit.
 */

export const dynamic = "force-dynamic"
export const maxDuration = 60

const BUDGET_MS = 45_000

export async function POST(request: Request) {
  const auth = authorizeCronRequest(request.headers.get("authorization"), process.env.CRON_SECRET)
  if (!auth.ok) {
    return NextResponse.json({ ok: false }, { status: auth.status })
  }

  try {
    const cfg = bookingConfig()
    const summary = await runBookingMaintenance({
      service: createServiceClient(),
      cfg: cfg.enabled ? cfg : null,
      deadline: Date.now() + BUDGET_MS,
    })
    // Counts only: no ids, names or provider data in the response or the log.
    console.info(JSON.stringify({ event: "booking_maintenance", ...summary }))
    return NextResponse.json({ ok: true, ...summary })
  } catch (error) {
    await reportBookingError(error, "recheck", { severity: "error", qualifier: "run" })
    return NextResponse.json({ ok: false }, { status: 500 })
  }
}
