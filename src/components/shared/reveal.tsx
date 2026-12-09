"use client"

import { motion } from "framer-motion"

import { slideUp, staggerContainer } from "@/lib/motion"

interface RevealProps {
  children: React.ReactNode
  className?: string
  /**
   * "scroll" (default) animates in the first time the element enters the
   * viewport — for below-the-fold marketing sections. "mount" animates
   * immediately when the component mounts — for above-the-fold content
   * like the dashboard, where waiting on a scroll observer would mean the
   * content never animates at all.
   */
  mode?: "mount" | "scroll"
}

export function Reveal({ children, className, mode = "scroll" }: RevealProps) {
  const trigger =
    mode === "mount"
      ? { animate: "visible" as const }
      : {
          whileInView: "visible" as const,
          viewport: { once: true, amount: 0.2 },
        }

  return (
    <motion.div
      initial="hidden"
      variants={staggerContainer}
      className={className}
      {...trigger}
    >
      {children}
    </motion.div>
  )
}

export function RevealItem({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  // Always slideUp, so the server HTML and the first client render match. A
  // reduced-motion swap here made them differ (the server can't know the
  // preference) and React logged a hydration mismatch. Reduced motion is
  // still honoured: the root <MotionConfig reducedMotion="user"> makes the
  // y move jump straight to its end, leaving only the opacity fade.
  return (
    <motion.div
      variants={slideUp}
      className={className}
    >
      {children}
    </motion.div>
  )
}

/**
 * A nested stagger group with no trigger of its own — it inherits the
 * "visible" state from the nearest ancestor `Reveal` (Framer Motion
 * propagates variants through the tree), so a group of `RevealItem`s inside
 * a `RevealGroup` staggers independently within a larger `Reveal` section.
 */
export function RevealGroup({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <motion.div variants={staggerContainer} className={className}>
      {children}
    </motion.div>
  )
}
