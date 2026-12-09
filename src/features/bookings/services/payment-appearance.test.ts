import { describe, expect, it } from "vitest"

import { rgbToHex, stripeAppearance } from "@/features/bookings/services/payment-appearance"

const tokens = {
  background: "#f8f6f3",
  foreground: "#1c1a17",
  mutedForeground: "#6b655d",
  primary: "#2f5d63",
  destructive: "#a8322d",
  border: "#c6c0b6",
  ring: "#2f5d63",
}

describe("the payment form's look", () => {
  it("uses the app's own colours, so it follows light and dark mode", () => {
    const a = stripeAppearance(tokens)
    expect(a.variables).toMatchObject({
      colorPrimary: tokens.primary,
      colorBackground: tokens.background,
      colorText: tokens.foreground,
      colorDanger: tokens.destructive,
    })
    const dark = stripeAppearance({ ...tokens, background: "#2e231b", foreground: "#efe6da" })
    expect(dark.variables?.colorBackground).toBe("#2e231b")
  })

  it("keeps Field Journal controls: 2px corners and 44px targets", () => {
    const a = stripeAppearance(tokens)
    expect(a.variables?.borderRadius).toBe("2px")
    // 20px line + 11px padding top and bottom + 1px borders = 44px.
    expect(a.rules?.[".Input"]).toMatchObject({ padding: "11px 12px", lineHeight: "20px" })
    expect(a.variables?.fontSizeBase).toBe("16px")
    expect(a.rules?.[".Tab"]).toMatchObject({ minHeight: "44px" })
  })

  it("converts channels to hex, clamped", () => {
    expect(rgbToHex(47, 93, 99)).toBe("#2f5d63")
    expect(rgbToHex(-4, 300, 0.4)).toBe("#00ff00")
  })
})
