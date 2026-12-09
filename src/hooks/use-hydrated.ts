import { useSyncExternalStore } from "react"

const subscribe = () => () => {}

/**
 * False on the server and during hydration, true afterwards.
 *
 * Use it to gate markup that depends on something only the browser knows (a
 * media query such as `prefers-reduced-motion`, storage, the viewport).
 * Rendering that markup during hydration makes the client's first render
 * differ from the server HTML, which React reports as error #418 and answers
 * by throwing the server HTML away and rebuilding the tree on the client.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  )
}
