// Pure catalog helpers: index the product list once with hash maps, then
// barcode/category lookups are instant and search is a single pass over
// prepared lowercase text. No React, no network.

import type { Product } from '@/types/database'
import { searchWords } from '@/lib/utils/search'

export interface CatalogIndex {
  /** Every product, sorted by name. */
  all: Product[]
  byBarcode: Map<string, Product>
  /** category id -> products, sorted by name. null = uncategorized. */
  byCategory: Map<string | null, Product[]>
  /** product id -> the text search looks in */
  searchText: Map<string, string>
}

export function buildIndex(products: Product[]): CatalogIndex {
  const collator = new Intl.Collator('en')
  const all = [...products].sort((a, b) => collator.compare(a.name, b.name))
  const byBarcode = new Map<string, Product>()
  const byCategory = new Map<string | null, Product[]>()
  const searchText = new Map<string, string>()

  for (const p of all) {
    if (p.barcode) byBarcode.set(p.barcode, p)
    const list = byCategory.get(p.category_id)
    if (list) list.push(p)
    else byCategory.set(p.category_id, [p])
    // Joined with a newline so a word can't match across two columns.
    searchText.set(p.id, [p.name, p.volume, p.barcode].filter(Boolean).join('\n').toLowerCase())
  }
  return { all, byBarcode, byCategory, searchText }
}

const onlyVisible = (list: Product[], showInactive: boolean) =>
  showInactive ? list : list.filter(p => p.is_active)

export function allProducts(idx: CatalogIndex, showInactive: boolean): Product[] {
  return onlyVisible(idx.all, showInactive)
}

/** Products in one category (null = uncategorized). */
export function productsInCategory(idx: CatalogIndex, categoryId: string | null, showInactive: boolean): Product[] {
  return onlyVisible(idx.byCategory.get(categoryId) ?? [], showInactive)
}

export function countByCategory(idx: CatalogIndex, showInactive: boolean) {
  const counts: Record<string, number> = {}
  let uncategorized = 0
  let total = 0
  for (const [categoryId, list] of idx.byCategory) {
    const n = onlyVisible(list, showInactive).length
    total += n
    if (categoryId === null) uncategorized = n
    else counts[categoryId] = n
  }
  return { counts, uncategorized, total }
}

/** Every typed word must appear in the name, size or barcode, in any order. */
export function searchCatalog(idx: CatalogIndex, text: string, showInactive: boolean): Product[] {
  const words = searchWords(text).map(w => w.toLowerCase())
  if (words.length === 0) return allProducts(idx, showInactive)
  return onlyVisible(idx.all, showInactive).filter(p => {
    const hay = idx.searchText.get(p.id) ?? ''
    return words.every(w => hay.includes(w))
  })
}

// ---- copy saved on the device, so the POS has products before the network answers

const CACHE_KEY = 'pos-catalog-v1'

export function loadSavedProducts(): Product[] | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null')
    return Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function saveProducts(products: Product[]) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(products))
  } catch {
    // Storage full or blocked — the in-memory catalog still works.
  }
}
