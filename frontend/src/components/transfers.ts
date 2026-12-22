import { createContext, useContext } from 'react'

/** The two lists in the transfers: what runs or waits, and what finished. */
export type TransferList = 'active' | 'history'

// The way to the transfers sheet/panel (TransferSheet), on its own so the
// dashboard can open it without importing the sheet, which imports the
// dashboard's speed panel.
export interface Transfers {
  /** opens the transfers on `list`, the active ones by default */
  open: (list?: TransferList) => void
  /** closes the panel again, for an opener that is a toggle */
  close?: () => void
  /** whether the sheet or panel is up, for the opener's aria-expanded */
  shown: boolean
}

export const TransfersCtx = createContext<Transfers>({ open: () => {}, shown: false })

/** What opens the transfers: the live activity and the dashboard's details. */
export const useTransfers = () => useContext(TransfersCtx)
