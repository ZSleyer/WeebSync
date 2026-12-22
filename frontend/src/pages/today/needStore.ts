import { HIDDEN_KEY, hiddenNeeds } from './needs'

// What the needs lists share. The Today section and the full page each run a
// list, so the rows waiting on their toast (`gone`) and the hidden prints live
// here: a row that left on one list stays away on the other, and the commit
// that runs when the first one unmounts still lands in the shared set. The
// count behind the hero and the app badge reads the same sets.
let goneKeys: ReadonlySet<string> = new Set()
let hiddenPrints: Set<string> | null = null
const listeners = new Set<() => void>()
export const emit = () => listeners.forEach((l) => l())
export const subscribe = (l: () => void) => {
  // the first list re-reads the storage: another tab may have hidden rows since
  if (listeners.size === 0) hiddenPrints = null
  listeners.add(l)
  return () => void listeners.delete(l)
}
export const getGone = () => goneKeys
export const getHidden = () => (hiddenPrints ??= hiddenNeeds())
export const setHidden = (next: Set<string>) => {
  hiddenPrints = next
  emit()
}
export const editGone = (edit: (g: Set<string>) => void) => {
  const next = new Set(goneKeys)
  edit(next)
  goneKeys = next
  emit()
}

/** Brings every hidden row back, from this browser's storage and this tab's. */
export function restoreHidden() {
  for (const store of [localStorage, sessionStorage]) {
    try {
      store.removeItem(HIDDEN_KEY)
    } catch {
      /* storage blocked: nothing was kept there */
    }
  }
  setHidden(new Set())
}
