"use client"

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react"

import { cn } from "@/lib/utils"

/**
 * The trip plan's two views, "Day by day" and "Calendar", as a tab pair.
 *
 * Both panels are rendered on the server and only one is shown, so switching is
 * instant and the day list keeps its anchors (`#day-N`) in the page. The chosen
 * view is mirrored in `?view=calendar` (replaceState, no navigation) so a reload
 * or a shared link opens the same view; the server reads it for the first render,
 * so there is no flash and no hydration mismatch.
 */

export type PlanView = "list" | "calendar"

const TAB_LABEL: Record<PlanView, string> = { list: "Day by day", calendar: "Calendar" }
const VIEWS: PlanView[] = ["list", "calendar"]
const DAY_HASH = /^#day-\d+$/

interface PlanViewsContext {
  /** Switch to the day list and scroll to that day. */
  showDayInList: (dayNumber: number) => void
}

const Context = createContext<PlanViewsContext | null>(null)

export function usePlanViews(): PlanViewsContext | null {
  return useContext(Context)
}

function scrollToHash(hash: string) {
  // After the list panel is un-hidden, so the target has a layout box.
  requestAnimationFrame(() => {
    document.getElementById(hash.slice(1))?.scrollIntoView({ block: "start" })
  })
}

export function TripPlanViews({
  initialView,
  list,
  calendar,
}: {
  initialView: PlanView
  list: React.ReactNode
  calendar: React.ReactNode
}) {
  const [view, setView] = useState<PlanView>(initialView)
  const baseId = useId()
  const tabRefs = useRef<Record<PlanView, HTMLButtonElement | null>>({ list: null, calendar: null })

  const choose = useCallback((next: PlanView) => {
    setView(next)
    try {
      const url = new URL(window.location.href)
      if (next === "calendar") url.searchParams.set("view", "calendar")
      else url.searchParams.delete("view")
      url.hash = ""
      window.history.replaceState(window.history.state, "", url)
    } catch {
      // Keeping the URL in step is a convenience; the view itself already changed.
    }
  }, [])

  // A link to a day (the "tight or busy" notice, a shared #day-N link) must land
  // in the list even while the calendar is showing.
  useEffect(() => {
    const onHash = () => {
      if (!DAY_HASH.test(window.location.hash)) return
      setView("list")
      scrollToHash(window.location.hash)
    }
    onHash()
    window.addEventListener("hashchange", onHash)
    return () => window.removeEventListener("hashchange", onHash)
  }, [])

  const showDayInList = useCallback(
    (dayNumber: number) => {
      choose("list")
      scrollToHash(`#day-${dayNumber}`)
    },
    [choose]
  )

  function onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    const index = VIEWS.indexOf(view)
    let next: PlanView | null = null
    if (event.key === "ArrowRight") next = VIEWS[(index + 1) % VIEWS.length] ?? null
    else if (event.key === "ArrowLeft") next = VIEWS[(index - 1 + VIEWS.length) % VIEWS.length] ?? null
    else if (event.key === "Home") next = "list"
    else if (event.key === "End") next = "calendar"
    if (!next) return
    event.preventDefault()
    choose(next)
    tabRefs.current[next]?.focus()
  }

  return (
    <Context.Provider value={{ showDayInList }}>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <h2 className="text-destination text-foreground">Itinerary</h2>
        <div role="tablist" aria-label="Itinerary view" className="border-border flex border-b">
          {VIEWS.map((v) => {
            const selected = v === view
            return (
              <button
                key={v}
                ref={(el) => {
                  tabRefs.current[v] = el
                }}
                type="button"
                role="tab"
                id={`${baseId}-tab-${v}`}
                aria-selected={selected}
                aria-controls={`${baseId}-panel-${v}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => choose(v)}
                onKeyDown={onKeyDown}
                className={cn(
                  "focus-visible:ring-ring -mb-px min-h-11 border-b-2 px-3 text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:outline-none",
                  selected
                    ? "border-primary text-foreground"
                    : "text-muted-foreground hover:text-foreground border-transparent"
                )}
              >
                {TAB_LABEL[v]}
              </button>
            )
          })}
        </div>
      </div>
      {VIEWS.map((v) => (
        <div
          key={v}
          role="tabpanel"
          id={`${baseId}-panel-${v}`}
          aria-labelledby={`${baseId}-tab-${v}`}
          hidden={v !== view}
        >
          {v === "list" ? list : calendar}
        </div>
      ))}
    </Context.Provider>
  )
}
