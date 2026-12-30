'use client'

import { useEffect } from 'react'
import { create } from 'zustand'
import { createClient } from '@/lib/supabase/client'
import { fetchAll } from '@/lib/supabase/fetch-all'
import { buildIndex, loadSavedProducts, saveProducts, type CatalogIndex } from '@/lib/catalog/catalog'
import type { Product } from '@/types/database'

const MIN_REFRESH_GAP_MS = 60_000
const REFRESH_EVERY_MS = 5 * 60_000

interface CatalogStore {
  index: CatalogIndex | null
  /** Set when the last refresh failed: what's shown may be out of date. */
  error: string | null
  syncedAt: number
  refresh: (opts?: { force?: boolean }) => Promise<void>
  /** Subtract what was just sold so stock badges stay right between refreshes. */
  applySold: (lines: { productId: string; qty: number }[]) => void
}

let inFlight: Promise<void> | null = null

export const useCatalog = create<CatalogStore>((set, get) => ({
  index: null,
  error: null,
  syncedAt: 0,

  refresh: ({ force = false } = {}) => {
    if (inFlight) return inFlight
    if (!force && Date.now() - get().syncedAt < MIN_REFRESH_GAP_MS) return Promise.resolve()

    if (!get().index) {
      const saved = loadSavedProducts()
      if (saved) set({ index: buildIndex(saved) })
    }

    inFlight = (async () => {
      try {
        const supabase = createClient()
        const products = await fetchAll<Product>((from, to) =>
          supabase.from('products').select('*').order('id').range(from, to)
        )
        saveProducts(products)
        set({ index: buildIndex(products), error: null, syncedAt: Date.now() })
      } catch (err) {
        set({ error: err instanceof Error ? err.message : 'Could not load products' })
      } finally {
        inFlight = null
      }
    })()
    return inFlight
  },

  applySold: lines => {
    const { index } = get()
    if (!index || lines.length === 0) return
    const sold = new Map<string, number>()
    for (const l of lines) sold.set(l.productId, (sold.get(l.productId) ?? 0) + l.qty)
    const products = index.all.map(p => (sold.has(p.id) ? { ...p, stocks: p.stocks - sold.get(p.id)! } : p))
    saveProducts(products)
    set({ index: buildIndex(products) })
  },
}))

/** Mount once on the POS: loads the catalog and keeps it fresh. */
export function useCatalogSync() {
  const refresh = useCatalog(s => s.refresh)
  useEffect(() => {
    refresh({ force: true })
    const onVisible = () => { if (document.visibilityState === 'visible') refresh() }
    const onOnline = () => { refresh({ force: true }) }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)
    const timer = setInterval(() => refresh(), REFRESH_EVERY_MS)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onOnline)
      clearInterval(timer)
    }
  }, [refresh])
}
