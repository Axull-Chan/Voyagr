/**
 * What to do when the traveller comes back from the payment form (Stripe sends
 * them to `return_url` after 3-D Secure, or we get the answer in place when no
 * redirect was needed). Pure, so the rules are tested rather than read off a
 * component.
 *
 * Statuses are Stripe's PaymentIntent statuses, as Nuitée's guide lists them
 * for this flow (docs.nuitee.com, "User payment with Stripe SDK", read Dec 2026):
 * `succeeded` / `requires_capture` mean the money is held and the booking can be
 * made; `processing` means wait — booking now could be refused as unpaid and
 * the hold would then lapse unused; anything that needs a new payment method
 * means the payment did not go through.
 */

export type PaymentReturnStep =
  | { kind: "complete" }
  | { kind: "wait"; message: string }
  | { kind: "retry"; message: string }

export const PAYMENT_MESSAGES = {
  processing:
    "Your bank is still processing the payment. Reload this page in a minute to finish the booking; nothing is booked until then.",
  failed: "Your payment didn't go through, so nothing was booked or charged. Check the details and try again.",
} as const

/** From the PaymentIntent status, when Stripe could be asked. */
export function stepForIntentStatus(status: string): PaymentReturnStep {
  switch (status) {
    case "succeeded":
    case "requires_capture":
      return { kind: "complete" }
    case "processing":
      return { kind: "wait", message: PAYMENT_MESSAGES.processing }
    case "requires_payment_method":
    case "requires_confirmation":
    case "requires_action":
    case "canceled":
      return { kind: "retry", message: PAYMENT_MESSAGES.failed }
    default:
      // An answer we don't know: let the provider decide. Book refuses an unpaid
      // transaction (2014 "payment not completed") and nothing is charged.
      return { kind: "complete" }
  }
}

/** From `redirect_status` alone, when Stripe can't be asked (e.g. the form's key isn't configured any more). */
export function stepForRedirectStatus(redirectStatus: string | null): PaymentReturnStep {
  if (redirectStatus === "failed") return { kind: "retry", message: PAYMENT_MESSAGES.failed }
  if (redirectStatus === "processing") return { kind: "wait", message: PAYMENT_MESSAGES.processing }
  return { kind: "complete" }
}

/** The query parameters Stripe appends to `return_url`, plus our own marker. */
export const PAYMENT_RETURN_PARAMS = ["payment", "payment_intent", "payment_intent_client_secret", "redirect_status"] as const

export function isPaymentReturn(params: { get(name: string): string | null }): boolean {
  return params.get("payment") === "return"
}

/**
 * The checkout page's own URL with `?payment=return` added — where Stripe sends
 * the traveller after the bank's check. Built from the page's origin and path,
 * never from anything the browser could have injected into the query.
 */
export function paymentReturnUrl(origin: string, pathname: string): string {
  const url = new URL(pathname, origin)
  url.search = "payment=return"
  return url.toString()
}
