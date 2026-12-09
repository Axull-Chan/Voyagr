"use client"

import { useEffect, useRef, useState, useTransition } from "react"
import Link from "next/link"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { toast } from "sonner"
import { CalendarDays, Download, Loader2, RefreshCw } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import { formatCurrency } from "@/lib/trips/trip-domain"
import { formatDateRange } from "@/features/trips/components/trip-card"
import {
  acceptPriceChangeAction,
  addBookingToTripAction,
  cancelBookingAction,
  completeBookingAction,
  discardSelectionAction,
  prebookRoomAction,
  resolvePendingBookingAction,
  type BookRoomResult,
} from "@/features/bookings/actions/booking.actions"
import { PaymentStep, stripeFor } from "@/features/bookings/components/payment-step"
import { TestBookingBadge } from "@/features/bookings/components/sandbox-notice"
import {
  isPaymentReturn,
  stepForIntentStatus,
  stepForRedirectStatus,
  type PaymentReturnStep,
} from "@/features/bookings/services/payment-return"
import { isTestBooking } from "@/lib/bookings/booking-access"
import {
  bookingStatusView,
  cancellationText,
  nightsBetween,
  priceChangeText,
  storedCancellation,
  totalText,
  unconfirmedNotice,
  type StatusTone,
} from "@/features/bookings/services/booking-view"
import type { CheckoutBooking } from "@/features/bookings/queries/bookings"

/**
 * One page for the whole checkout, driven by the booking's stored status. After
 * every action the page re-reads the row from the server (`router.refresh()`),
 * so what's on screen is always the database's state, never a local guess.
 */

const TONE: Record<StatusTone, string> = {
  neutral: "text-muted-foreground",
  notice: "text-notice-foreground",
  positive: "text-primary",
  danger: "text-destructive",
}

export interface CheckoutPayment {
  /** Stripe publishable key for the booking's own mode, or null (not configured, or another mode). */
  publishableKey: string | null
  /** Why a new payment can't start right now (kill switch, form not configured). */
  pausedReason: string | null
  /** The deployment runs in the booking's own mode (a preview never touches a live booking). */
  modeMatches: boolean
}

export function BookingCheckout({ booking, payment }: { booking: CheckoutBooking; payment: CheckoutPayment }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [busyLabel, setBusyLabel] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  // The Stripe client secret for the current price check: held in memory only
  // (never stored, never in a URL we build). Lost on reload -> "Continue to
  // payment" runs a fresh price check, which opens a fresh payment.
  const [clientSecret, setClientSecret] = useState<string | null>(null)
  const returning = usePaymentReturn(
    booking,
    payment.publishableKey,
    (r) => {
      if (!r.ok) setError(r.error)
      else if (r.message) setMessage(r.message)
    },
    // A payment that didn't go through can be retried with the same payment (Stripe's guidance).
    setClientSecret
  )

  const view = bookingStatusView(booking.status)
  // Computed at render: the page is server-rendered fresh on every visit and refresh.
  const overdue = unconfirmedNotice(booking)
  const nights = nightsBetween(booking.check_in, booking.check_out)
  const quoted = Number(booking.quoted_total)
  const checked = booking.prebook_total === null ? null : Number(booking.prebook_total)
  const change = checked === null ? null : priceChangeText(quoted, checked, booking.currency)
  const needsAcceptance = booking.status === "prebooked" && change !== null && !booking.price_change_accepted_at
  const shownTotal = booking.status === "booked" && booking.final_total !== null ? Number(booking.final_total) : (checked ?? quoted)
  const cancel = cancellationText(storedCancellation(booking.cancellation_policy, booking.refundable_until))
  const tripHref = booking.trip_id ? `/trips/${booking.trip_id}` : "/trips"
  const searchHref = booking.trip_id ? `/trips/${booking.trip_id}/stays` : "/trips"

  function checkPrice() {
    setError(null)
    setMessage(null)
    setClientSecret(null)
    setBusyLabel("Checking with the hotel…")
    startTransition(async () => {
      const r = await prebookRoomAction(booking.id)
      setBusyLabel(null)
      if (!r.ok) setError(r.error)
      else setClientSecret(r.clientSecret)
      router.refresh()
    })
  }

  function onBooked(r: BookRoomResult) {
    setClientSecret(null)
    if (!r.ok) setError(r.error)
    else setMessage(r.message)
    router.refresh()
  }

  const canPay = payment.modeMatches && !payment.pausedReason && payment.publishableKey !== null

  function run(label: string, fn: () => Promise<{ ok: boolean; error?: string; message?: string } & Record<string, unknown>>) {
    setError(null)
    setMessage(null)
    setBusyLabel(label)
    startTransition(async () => {
      const r = await fn()
      setBusyLabel(null)
      if (!r.ok) setError(r.error ?? "Something went wrong. Please try again.")
      else if (typeof r.message === "string") setMessage(r.message)
      router.refresh()
    })
  }

  return (
    <div className="grid gap-8 lg:grid-cols-[1fr_20rem] lg:items-start">
      <section aria-labelledby="checkout-heading" className="min-w-0 space-y-6">
        <header className="space-y-2">
          <p className={cn("text-eyebrow", TONE[view.tone])} aria-live="polite">
            {view.label}
          </p>
          <h1 id="checkout-heading" className="text-headline text-foreground">
            {booking.hotel_name}
          </h1>
          {isTestBooking(booking.mode) ? <TestBookingBadge /> : null}
          {booking.address ? <p className="text-muted-foreground text-sm">{booking.address}</p> : null}
          <p className="text-muted-foreground text-sm">
            {needsAcceptance ? "The hotel quoted a different price. Review it before you continue." : view.description}
          </p>
        </header>

        {error ? (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        ) : null}
        {message ? (
          <p role="status" className="text-foreground text-sm">
            {message}
          </p>
        ) : null}

        {returning ? (
          <p role="status" className="text-foreground inline-flex items-center gap-2 text-sm">
            <Loader2 aria-hidden="true" className="size-4 animate-spin" />
            {returning}
          </p>
        ) : null}

        {!payment.modeMatches && (booking.status === "room_selected" || booking.status === "prebooked") ? (
          <p className="text-muted-foreground text-sm">
            {isTestBooking(booking.mode)
              ? "This was a test checkout started before real bookings were switched on. Nothing was charged. Please search again."
              : "This checkout can only be continued on the live Voyagr site."}
          </p>
        ) : null}

        {booking.status === "room_selected" && payment.modeMatches && payment.pausedReason ? (
          <p className="text-muted-foreground text-sm">{payment.pausedReason}</p>
        ) : null}

        {booking.status === "room_selected" && canPay && !returning ? (
          <div className="space-y-3">
            <p className="text-muted-foreground text-sm">
              Prices change quickly. Checking asks the hotel to confirm this room and price right now — it can take
              up to two minutes.
            </p>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button size="lg" disabled={pending} onClick={checkPrice}>
                {busyLabel ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                {busyLabel ?? "Check price and availability"}
              </Button>
              <DiscardButton bookingId={booking.id} searchHref={searchHref} disabled={pending} />
            </div>
          </div>
        ) : null}

        {booking.status === "prebooked" && needsAcceptance && canPay && !returning ? (
          <div className="space-y-3">
            <p role="alert" className="border-notice-border bg-notice text-notice-foreground rounded-sm border px-3 py-2 text-sm">
              {change}
            </p>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button size="lg" disabled={pending} onClick={() => run("Saving…", () => acceptPriceChangeAction(booking.id))}>
                Accept {formatCurrency(checked ?? quoted, booking.currency)}
              </Button>
              <DiscardButton bookingId={booking.id} searchHref={searchHref} disabled={pending} label="Choose a different room" />
            </div>
          </div>
        ) : null}

        {booking.status === "prebooked" && !needsAcceptance && payment.modeMatches && payment.pausedReason && !returning ? (
          <p className="text-muted-foreground text-sm">{payment.pausedReason}</p>
        ) : null}

        {booking.status === "prebooked" && !needsAcceptance && canPay && !returning ? (
          clientSecret && payment.publishableKey ? (
            <PaymentStep
              bookingId={booking.id}
              publishableKey={payment.publishableKey}
              clientSecret={clientSecret}
              initialGuest={{
                firstName: booking.guest_first_name ?? "",
                lastName: booking.guest_last_name ?? "",
                email: booking.guest_email ?? "",
              }}
              totalLabel={totalText(shownTotal, booking.currency, nights)}
              cancelText={cancel.text}
              disabled={pending}
              onBooked={onBooked}
              onRecheck={checkPrice}
            />
          ) : (
            <div className="space-y-3">
              <p className="text-muted-foreground text-sm">
                The price was checked earlier. Continuing re-checks it with the hotel and opens the payment form.
              </p>
              <Button size="lg" disabled={pending} onClick={checkPrice}>
                {busyLabel ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
                {busyLabel ?? "Continue to payment"}
              </Button>
            </div>
          )
        ) : null}

        {booking.status === "booking" || booking.status === "pending_confirmation" ? (
          <div className="space-y-3">
            {overdue ? (
              <p role="status" className="border-notice-border bg-notice text-notice-foreground rounded-sm border px-3 py-2 text-sm">
                {overdue.long}
              </p>
            ) : (
              <p className="text-muted-foreground text-sm">
                Don&apos;t book this room again elsewhere yet: the booking may already have gone through.
              </p>
            )}
            <Button size="lg" variant="outline" disabled={pending} onClick={() => run("Checking…", () => resolvePendingBookingAction(booking.id))}>
              {busyLabel ? <Loader2 aria-hidden="true" className="animate-spin" /> : <RefreshCw aria-hidden="true" />}
              {busyLabel ?? "Check status"}
            </Button>
          </div>
        ) : null}

        {booking.status === "booked" ? (
          <BookedDetails booking={booking} cancel={cancel} disabled={pending} total={shownTotal} receipt={payment.modeMatches} />
        ) : null}

        {booking.status === "failed" || booking.status === "cancelled" ? (
          <div className="space-y-3">
            {booking.failure_message ? <p className="text-muted-foreground text-sm">{booking.failure_message}</p> : null}
            <Button size="lg" nativeButton={false} render={<Link href={searchHref} />}>
              Search again
            </Button>
          </div>
        ) : null}

        <p className="text-muted-foreground text-caption">
          <Link href={tripHref} className="focus-visible:ring-ring rounded-sm underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none">
            Back to the trip
          </Link>
        </p>
      </section>

      <aside aria-label="Stay summary" className="border-border space-y-3 border-t pt-4 lg:border-t-0 lg:pt-0">
        <dl className="divide-border border-border divide-y border-y">
          <SummaryRow label="Room" value={booking.room_name ?? "Room"} />
          <SummaryRow
            label="Dates"
            value={
              <span className="inline-flex items-center gap-1.5">
                <CalendarDays aria-hidden="true" className="size-3.5" />
                {formatDateRange(booking.check_in, booking.check_out)} · {nights} {nights === 1 ? "night" : "nights"}
              </span>
            }
          />
          <SummaryRow label="Guests" value={`${booking.adults} ${booking.adults === 1 ? "adult" : "adults"}${booking.children ? `, ${booking.children} ${booking.children === 1 ? "child" : "children"}` : ""}`} />
          <SummaryRow label={booking.status === "booked" ? (isTestBooking(booking.mode) ? "Total (not charged)" : "Paid") : "Total"} value={<span className="text-data-md">{formatCurrency(shownTotal, booking.currency)}</span>} />
          <SummaryRow label="Cancellation" value={cancel.text} />
        </dl>
      </aside>
    </div>
  )
}

function SummaryRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-2.5">
      <dt className="text-caption text-muted-foreground shrink-0">{label}</dt>
      <dd className="text-foreground min-w-0 text-right text-sm">{value}</dd>
    </div>
  )
}

function DiscardButton({ bookingId, searchHref, disabled, label = "Choose a different room" }: { bookingId: string; searchHref: string; disabled: boolean; label?: string }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  return (
    <Button
      size="lg"
      variant="outline"
      disabled={disabled || pending}
      onClick={() =>
        start(async () => {
          await discardSelectionAction(bookingId)
          router.push(searchHref)
        })
      }
    >
      {label}
    </Button>
  )
}

function BookedDetails({
  booking,
  cancel,
  disabled,
  total,
  receipt,
}: {
  booking: CheckoutBooking
  cancel: { text: string; tone: "positive" | "caution" }
  disabled: boolean
  total: number
  /** Offer the provider's invoice (only from a deployment in the booking's own mode). */
  receipt: boolean
}) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [pending, start] = useTransition()
  const [error, setError] = useState<string | null>(null)

  function confirmCancel() {
    setError(null)
    start(async () => {
      const r = await cancelBookingAction(booking.id)
      if (!r.ok) {
        setError(r.error)
        return
      }
      setOpen(false)
      toast.success(
        r.refundAmount !== null && r.currency
          ? `Booking cancelled. Refund: ${formatCurrency(r.refundAmount, r.currency)}.`
          : "Booking cancelled."
      )
      router.refresh()
    })
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="status" className="border-primary text-primary rounded-sm border px-1.5">
          Booked
        </Badge>
        {booking.confirmation_code ? (
          <span className="text-data-sm text-foreground">Confirmation {booking.confirmation_code}</span>
        ) : null}
      </div>
      <p className="text-data-md text-foreground">{formatCurrency(total, booking.currency)}</p>
      <p className="text-sm">{cancel.text}</p>
      {receipt && booking.trip_id ? (
        <p className="text-sm">
          <a
            href={`/trips/${booking.trip_id}/stays/${booking.id}/invoice`}
            className="text-primary focus-visible:ring-ring inline-flex min-h-11 items-center gap-1.5 rounded-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none"
          >
            <Download aria-hidden="true" className="size-4" />
            Download receipt (PDF)
          </a>
          <span className="text-muted-foreground text-caption block">
            {isTestBooking(booking.mode) ? "A test invoice: nothing was charged." : "Issued by our booking provider, which took the payment."}
          </span>
        </p>
      ) : null}
      {booking.trip_id && !booking.hotel_id ? (
        <AddToTrip bookingId={booking.id} />
      ) : (
        <p className="text-muted-foreground text-caption">
          This stay is on your trip: the map, route, budget{booking.payment_timing === "pay_now" ? ", a logged expense" : ""} and
          the trip assistant all use it.
        </p>
      )}
      <Button variant="outline" size="lg" disabled={disabled} onClick={() => setOpen(true)}>
        Cancel booking
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cancel this booking?</DialogTitle>
            <DialogDescription>
              {booking.hotel_name}, {formatDateRange(booking.check_in, booking.check_out)}. {cancel.text}. The hotel&apos;s
              cancellation terms decide any refund; this can&apos;t be undone.
            </DialogDescription>
          </DialogHeader>
          {error ? (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} autoFocus>
              Keep booking
            </Button>
            <Button type="button" variant="destructive" disabled={pending} onClick={confirmCancel}>
              {pending ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              {pending ? "Cancelling…" : "Cancel booking"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** Shown only when a confirmed booking didn't make it onto the trip (a write after booking failed). */
function AddToTrip({ bookingId }: { bookingId: string }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [error, setError] = useState<string | null>(null)
  return (
    <div className="border-notice-foreground/40 space-y-2 border-l-2 pl-3">
      <p className="text-sm">This booking is confirmed, but it isn&apos;t on your trip plan yet.</p>
      {error ? (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      ) : null}
      <Button
        variant="outline"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setError(null)
            const r = await addBookingToTripAction(bookingId)
            if (!r.ok) {
              setError(r.error)
              return
            }
            router.refresh()
          })
        }
      >
        {pending ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
        {pending ? "Adding…" : "Add to trip"}
      </Button>
    </div>
  )
}

/**
 * Finishes a checkout when the bank sends the traveller back here
 * (`?payment=return&payment_intent=…&payment_intent_client_secret=…&redirect_status=…`).
 * Asks Stripe what happened to the payment, books if it went through, and
 * strips Stripe's parameters from the address bar either way so the client
 * secret doesn't sit in history. Runs once per page load; a repeat call is
 * harmless anyway (`completeBookingAction` is a compare-and-set).
 * Returns the line to show while it works, or null.
 */
function usePaymentReturn(
  booking: Pick<CheckoutBooking, "id" | "status">,
  publishableKey: string | null,
  report: (r: BookRoomResult) => void,
  retryWith: (clientSecret: string) => void
): string | null {
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()
  const started = useRef(false)
  const [line, setLine] = useState<string | null>(null)
  const reportRef = useRef(report)
  reportRef.current = report

  useEffect(() => {
    if (started.current || !isPaymentReturn(params)) return
    started.current = true
    const clientSecret = params.get("payment_intent_client_secret")
    const redirectStatus = params.get("redirect_status")
    const strip = () => router.replace(pathname, { scroll: false })
    if (booking.status !== "prebooked") {
      strip()
      return
    }

    // No cleanup/cancel flag on purpose: `started` already makes this run once,
    // and cancelling on unmount (React's dev double-mount) would drop the only run.
    void (async () => {
      setLine("Checking your payment…")
      let step: PaymentReturnStep = stepForRedirectStatus(redirectStatus)
      if (publishableKey && clientSecret) {
        try {
          const stripe = await stripeFor(publishableKey)
          const res = await stripe?.retrievePaymentIntent(clientSecret)
          if (res?.paymentIntent) step = stepForIntentStatus(res.paymentIntent.status)
        } catch {
          // Fall back to redirect_status; the provider still refuses an unpaid booking.
        }
      }
      if (step.kind === "wait") {
        // Keep the address as it is, so reloading the page checks again.
        setLine(null)
        reportRef.current({ ok: false, error: step.message })
        return
      }
      strip()
      if (step.kind === "retry") {
        setLine(null)
        reportRef.current({ ok: false, error: step.message })
        if (clientSecret) retryWith(clientSecret)
        return
      }
      setLine("Booking your room…")
      const result = await completeBookingAction(booking.id)
      setLine(null)
      reportRef.current(result)
      router.refresh()
    })()
    // Deliberately once per page load: params are read the first time only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return line
}
