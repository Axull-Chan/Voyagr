import type { Appearance } from "@stripe/stripe-js"

/**
 * The Stripe payment fields live in Stripe's iframe, which can't read this
 * app's CSS variables, so the Field Journal tokens are handed over as values.
 * `stripeAppearance` is pure (tested); `cssColorToHex` needs a browser.
 */

export interface ThemeTokens {
  background: string
  foreground: string
  mutedForeground: string
  primary: string
  destructive: string
  border: string
  ring: string
}

/** Field Journal controls: 2px corners, 44px touch targets, the system UI stack (Stripe can't load our self-hosted Geist). */
export function stripeAppearance(t: ThemeTokens): Appearance {
  return {
    theme: "flat",
    variables: {
      colorPrimary: t.primary,
      colorBackground: t.background,
      colorText: t.foreground,
      colorTextSecondary: t.mutedForeground,
      colorTextPlaceholder: t.mutedForeground,
      colorDanger: t.destructive,
      colorIcon: t.mutedForeground,
      borderRadius: "2px",
      fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
      fontSizeBase: "16px",
      spacingUnit: "4px",
      focusBoxShadow: `0 0 0 2px ${t.ring}`,
      focusOutline: "none",
    },
    rules: {
      ".Input": { border: `1px solid ${t.border}`, padding: "11px 12px", lineHeight: "20px", boxShadow: "none", backgroundColor: t.background },
      ".Input:focus": { border: `1px solid ${t.ring}` },
      ".Input--invalid": { border: `1px solid ${t.destructive}` },
      ".Tab": { border: `1px solid ${t.border}`, minHeight: "44px", boxShadow: "none", backgroundColor: t.background },
      ".Tab--selected": { border: `1px solid ${t.primary}`, color: t.foreground },
      ".Label": { color: t.foreground, fontWeight: "500" },
      ".Error": { color: t.destructive },
    },
  }
}

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0")

export function rgbToHex(r: number, g: number, b: number): string {
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`
}

let probe: CanvasRenderingContext2D | null | undefined

/**
 * Any CSS colour the browser understands (oklch included) -> `#rrggbb` in sRGB,
 * by painting one pixel and reading it back. Null when there is no browser or
 * the value isn't a colour.
 */
export function cssColorToHex(value: string): string | null {
  if (!value || typeof document === "undefined") return null
  if (probe === undefined) probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
  if (!probe) return null
  probe.clearRect(0, 0, 1, 1)
  probe.fillStyle = "#000"
  probe.fillStyle = value
  probe.fillRect(0, 0, 1, 1)
  const [r = 0, g = 0, b = 0, a = 0] = probe.getImageData(0, 0, 1, 1).data
  return a === 0 ? null : rgbToHex(r, g, b)
}
