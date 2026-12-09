import { NextResponse } from "next/server"

import { createClient } from "@/lib/supabase/server"
import { createServiceClient } from "@/lib/supabase/service"
import { bookingConfig } from "@/lib/config/providers"
import { invoiceAccess, invoiceFilename } from "@/lib/bookings/booking-access"
import { bookingIdSchema } from "@/features/bookings/schemas/booking.schemas"
import { loadOwnBooking } from "@/features/bookings/services/booking-lifecycle"
import { reportBookingError } from "@/features/bookings/services/report-booking"
import { fetchInvoicePdf } from "@/integrations/liteapi/client"

/**
 * GET /trips/:id/stays/:bookingId/invoice — the guest's receipt, proxied.
 *
 * The provider's invoice URL carries our API key as a query parameter, so the
 * browser is never sent there: this route fetches the PDF server-side and
 * streams it back. The booking is read with the service client but always
 * scoped to the signed-in user's id (and the trip in the path), so someone
 * else's booking reads as missing. `no-store`: private, per-user data.
 */

const notFound = () => NextResponse.json({ error: "Receipt not found." }, { status: 404 })

export async function GET(_request: Request, { params }: { params: Promise<{ id: string; bookingId: string }> }) {
  const { id, bookingId } = await params
  if (!bookingIdSchema.safeParse(bookingId).success || !bookingIdSchema.safeParse(id).success) return notFound()

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "Sign in to download this receipt." }, { status: 401 })

  const row = await loadOwnBooking(createServiceClient(), user.id, bookingId).catch(() => null)
  if (!row || row.trip_id !== id) return notFound()

  const cfg = bookingConfig()
  const access = invoiceAccess(row, cfg)
  if (!access.ok || !cfg.enabled) {
    return NextResponse.json({ error: access.ok ? "Receipts aren't available right now." : access.error }, { status: 409 })
  }

  try {
    const pdf = await fetchInvoicePdf(cfg, row.booking_id as string)
    return new NextResponse(pdf, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${invoiceFilename(row.confirmation_code)}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    })
  } catch (error) {
    await reportBookingError(error, "invoice", { row })
    return NextResponse.json(
      { error: "The receipt couldn't be downloaded right now. Please try again in a few minutes." },
      { status: 502 }
    )
  }
}
