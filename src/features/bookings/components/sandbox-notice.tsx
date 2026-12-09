import { FlaskConical } from "lucide-react"

/**
 * Always visible on the booking screens while booking runs in sandbox mode, and
 * only then (live mode has no banner; each leftover test booking carries its own
 * "Test booking" label instead — see `TestBookingBadge`). Not dismissible: the
 * point is that nobody mistakes a test booking for a real one.
 */
export function SandboxNotice({ className }: { className?: string }) {
  return (
    <p
      role="note"
      className={`border-notice-border bg-notice text-notice-foreground flex items-start gap-2 rounded-sm border px-3 py-2 text-sm ${className ?? ""}`}
    >
      <FlaskConical aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span>
        <strong className="font-semibold">Test mode.</strong> Bookings are simulated and nothing is charged. Pay with a
        test card such as <span className="text-data-sm whitespace-nowrap">4242 4242 4242 4242</span>, any future date and
        any CVC; real cards are refused.
      </span>
    </p>
  )
}

/** A permanent label on a booking made in test mode, wherever it is shown. */
export function TestBookingBadge({ className }: { className?: string }) {
  return (
    <span
      className={`border-notice-border text-notice-foreground inline-flex items-center gap-1 rounded-sm border px-1.5 text-xs font-medium ${className ?? ""}`}
    >
      <FlaskConical aria-hidden="true" className="size-3" />
      Test booking
    </span>
  )
}
