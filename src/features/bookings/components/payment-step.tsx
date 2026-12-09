"use client"

import { useEffect, useId, useMemo, useState } from "react"
import { usePathname } from "next/navigation"
import { useTheme } from "next-themes"
import { Loader2, Lock } from "lucide-react"
// The "pure" entry: Stripe.js is fetched only when `loadStripe` is first called
// (the payment form, or checking a returning payment), not on every page that
// imports this file — the default entry injects the script on import.
import { loadStripe } from "@stripe/stripe-js/pure"
import type { Appearance, Stripe } from "@stripe/stripe-js"
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"
import { completeBookingAction, saveGuestDetailsAction, type BookRoomResult } from "@/features/bookings/actions/booking.actions"
import { paymentReturnUrl, stepForIntentStatus } from "@/features/bookings/services/payment-return"
import { cssColorToHex, stripeAppearance, type ThemeTokens } from "@/features/bookings/services/payment-appearance"

/**
 * The lead guest and the card, in one form with one button. Card details go
 * from Stripe's own fields (an iframe) straight to Stripe on LiteAPI's account;
 * this app never sees or stores them. On submit: save the guest (so the page
 * the bank returns to can finish the booking), confirm the payment with Stripe
 * (3-D Secure happens here, and may leave the page), then book.
 */

const stripeByKey = new Map<string, Promise<Stripe | null>>()

/** One Stripe.js instance per publishable key, loaded on first use only (it is a third-party script). */
export function stripeFor(publishableKey: string): Promise<Stripe | null> {
  let p = stripeByKey.get(publishableKey)
  if (!p) {
    p = loadStripe(publishableKey)
    stripeByKey.set(publishableKey, p)
  }
  return p
}

const TOKEN_VARS: Record<keyof ThemeTokens, string> = {
  background: "--background",
  foreground: "--foreground",
  mutedForeground: "--muted-foreground",
  primary: "--primary",
  destructive: "--destructive",
  border: "--input",
  ring: "--ring",
}

/** Reads the app's colour tokens as hex (Stripe's iframe can't see our CSS variables, and may not parse oklch). */
function readTokens(): ThemeTokens | null {
  if (typeof document === "undefined") return null
  const style = getComputedStyle(document.documentElement)
  const out: Partial<ThemeTokens> = {}
  for (const [key, cssVar] of Object.entries(TOKEN_VARS) as [keyof ThemeTokens, string][]) {
    const hex = cssColorToHex(style.getPropertyValue(cssVar).trim())
    if (!hex) return null
    out[key] = hex
  }
  return out as ThemeTokens
}

function useAppearance(): Appearance | undefined {
  const { resolvedTheme } = useTheme()
  const [appearance, setAppearance] = useState<Appearance | undefined>(undefined)
  useEffect(() => {
    // After the theme class has been applied, so the tokens read are the new ones.
    const id = requestAnimationFrame(() => {
      const tokens = readTokens()
      setAppearance(tokens ? stripeAppearance(tokens) : undefined)
    })
    return () => cancelAnimationFrame(id)
  }, [resolvedTheme])
  return appearance
}

export interface Guest {
  firstName: string
  lastName: string
  email: string
}

export function PaymentStep({
  bookingId,
  publishableKey,
  clientSecret,
  initialGuest,
  totalLabel,
  cancelText,
  disabled,
  onBooked,
  onRecheck,
}: {
  bookingId: string
  publishableKey: string
  clientSecret: string
  initialGuest: Guest
  totalLabel: string
  cancelText: string
  disabled: boolean
  onBooked: (result: BookRoomResult) => void
  onRecheck: () => void
}) {
  const appearance = useAppearance()
  const stripePromise = useMemo(() => stripeFor(publishableKey), [publishableKey])
  // `appearance` is passed on every render; Elements applies a change in place,
  // so switching theme restyles the fields without losing what was typed.
  return (
    <Elements stripe={stripePromise} options={{ clientSecret, appearance, loader: "auto" }}>
      <PaymentForm
        bookingId={bookingId}
        initialGuest={initialGuest}
        totalLabel={totalLabel}
        cancelText={cancelText}
        disabled={disabled}
        onBooked={onBooked}
        onRecheck={onRecheck}
      />
    </Elements>
  )
}

function PaymentForm({
  bookingId,
  initialGuest,
  totalLabel,
  cancelText,
  disabled,
  onBooked,
  onRecheck,
}: {
  bookingId: string
  initialGuest: Guest
  totalLabel: string
  cancelText: string
  disabled: boolean
  onBooked: (result: BookRoomResult) => void
  onRecheck: () => void
}) {
  const stripe = useStripe()
  const elements = useElements()
  const pathname = usePathname()
  const id = useId()
  const [guest, setGuest] = useState<Guest>(initialGuest)
  const [errors, setErrors] = useState<Partial<Record<keyof Guest, string>>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [stage, setStage] = useState<null | "saving" | "paying" | "booking">(null)
  const [ready, setReady] = useState(false)
  const busy = stage !== null

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!stripe || !elements || busy) return
    setFormError(null)

    const next: Partial<Record<keyof Guest, string>> = {}
    if (!guest.firstName.trim()) next.firstName = "Enter a first name."
    if (!guest.lastName.trim()) next.lastName = "Enter a last name."
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guest.email.trim())) next.email = "Enter a valid email."
    setErrors(next)
    // Stripe validates its own fields and shows its own field-level hints.
    const { error: fieldsError } = await elements.submit()
    if (Object.keys(next).length > 0 || fieldsError) return

    const trimmed = { firstName: guest.firstName.trim(), lastName: guest.lastName.trim(), email: guest.email.trim() }
    setStage("saving")
    const saved = await saveGuestDetailsAction({ bookingId, guest: trimmed })
    if (!saved.ok) {
      setStage(null)
      setFormError(saved.error)
      return
    }

    setStage("paying")
    const { error, paymentIntent } = await stripe.confirmPayment({
      elements,
      confirmParams: {
        return_url: paymentReturnUrl(window.location.origin, pathname),
        payment_method_data: { billing_details: { name: `${trimmed.firstName} ${trimmed.lastName}`, email: trimmed.email } },
      },
      // Leave the page only when the bank needs it (3-D Secure); otherwise finish here.
      redirect: "if_required",
    })
    if (error) {
      setStage(null)
      // Stripe's own message for card errors ("Your card was declined."); ours otherwise.
      setFormError(
        error.type === "card_error" || error.type === "validation_error"
          ? (error.message ?? "Your card was declined.")
          : "The payment couldn't be completed. Nothing was charged. Please try again."
      )
      return
    }
    const step = stepForIntentStatus(paymentIntent?.status ?? "")
    if (step.kind !== "complete") {
      setStage(null)
      setFormError(step.message)
      return
    }
    setStage("booking")
    const result = await completeBookingAction(bookingId)
    setStage(null)
    onBooked(result)
  }

  const label = stage === "saving" ? "Saving…" : stage === "paying" ? "Confirming payment…" : stage === "booking" ? "Booking…" : "Pay and book"

  const field = (key: keyof Guest, text: string, props: React.ComponentProps<typeof Input>) => (
    <div className="grid gap-1.5">
      <Label htmlFor={`${id}-${key}`}>{text}</Label>
      <Input
        id={`${id}-${key}`}
        aria-invalid={errors[key] ? true : undefined}
        aria-describedby={errors[key] ? `${id}-${key}-error` : undefined}
        value={guest[key]}
        onChange={(e) => setGuest((g) => ({ ...g, [key]: e.target.value }))}
        disabled={busy}
        {...props}
      />
      {errors[key] ? (
        <p id={`${id}-${key}-error`} role="alert" className="text-destructive text-sm">
          {errors[key]}
        </p>
      ) : null}
    </div>
  )

  return (
    <form onSubmit={submit} noValidate className="space-y-6">
      <fieldset className="space-y-4">
        <legend className="text-day-heading text-foreground mb-3">Lead guest</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {field("firstName", "First name", { autoComplete: "given-name" })}
          {field("lastName", "Last name", { autoComplete: "family-name" })}
          <div className="sm:col-span-2">{field("email", "Email", { type: "email", autoComplete: "email" })}</div>
        </div>
        <p className="text-muted-foreground text-caption">
          Sent to the hotel and our booking provider to hold the room.
        </p>
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-day-heading text-foreground mb-3">Payment</legend>
        <div className={cn("min-h-[11rem]", !ready && "animate-pulse")}>
          <PaymentElement
            options={{ layout: "tabs", fields: { billingDetails: { name: "never", email: "never" } } }}
            onReady={() => setReady(true)}
          />
        </div>
        <p className="text-muted-foreground text-caption inline-flex items-start gap-1.5">
          <Lock aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          Card details go straight to Stripe, which processes the payment for our booking provider. Voyagr never sees or
          stores them.
        </p>
      </fieldset>

      <div className="border-border space-y-1 border-t pt-4">
        <p className="text-data-md text-foreground">{totalLabel}</p>
        <p className="text-muted-foreground text-sm">{cancelText}</p>
      </div>

      {formError ? (
        <p role="alert" className="text-destructive text-sm">
          {formError}
        </p>
      ) : null}

      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="submit" size="lg" disabled={disabled || busy || !stripe || !elements || !ready}>
          {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
          {label}
        </Button>
        <Button type="button" size="lg" variant="outline" disabled={disabled || busy} onClick={onRecheck}>
          Check the price again
        </Button>
      </div>
    </form>
  )
}
