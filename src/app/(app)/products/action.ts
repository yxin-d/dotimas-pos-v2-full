'use server'

import { createClient } from '@/lib/supabase/server'
import * as XLSX from 'xlsx'
import { revalidatePath } from 'next/cache'
import type { Product } from '@/types/database'

// ------------------- CREATE / UPDATE (used by the quick-preview pane) -------------------

export interface ProductPayload {
  name: string
  sku: string | null
  barcode: string | null      // optional everywhere — no schema/UI requirement
  volume: string | null
  category_id: string | null
  price: number
  cost: number
  stocks: number
  low_stock_threshold: number
  is_active: boolean
}

function generateSku(categoryName: string, name: string, volume?: string | null): string {
  const slug = (s: string, max: number) =>
    s.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max)
  const parts = [slug(categoryName, 12), slug(name, 20)]
  if (volume) parts.push(slug(volume, 10))
  return parts.filter(Boolean).join('-') || 'ITEM'
}

// Errors are returned, not thrown — see the NOTE in pos/action.ts. A thrown
// "duplicate barcode" reached staff only as a generic server error.
type SaveResult = { product: Product | null; error: string | null }

function saveError(error: { code?: string; message: string }): string {
  if (error.code === '23505') {
    if (error.message.includes('barcode')) return 'Another product already uses that barcode'
    if (error.message.includes('sku')) return 'Another product already uses that SKU'
  }
  return error.message
}

export async function createProduct(payload: ProductPayload, categoryName?: string): Promise<SaveResult> {
  const supabase = await createClient()

  let sku = payload.sku
  if (!sku) {
    const base = generateSku(categoryName ?? 'ITEM', payload.name, payload.volume)
    let candidate = base
    let n = 2
    // Dedupe against existing SKUs
    while (true) {
      const { data } = await supabase.from('products').select('id').eq('sku', candidate).maybeSingle()
      if (!data) break
      candidate = `${base}-${n}`
      n++
    }
    sku = candidate
  }

  const { data, error } = await supabase
    .from('products')
    .insert({ ...payload, sku })
    .select('*, product_categories(name)')
    .single()

  if (error) return { product: null, error: saveError(error) }
  revalidatePath('/products')
  return { product: data as Product, error: null }
}

export async function updateProduct(id: string, payload: ProductPayload): Promise<SaveResult> {
  const supabase = await createClient()
  const { data, error } = await supabase
    .from('products')
    .update(payload)
    .eq('id', id)
    .select('*, product_categories(name)')
    .single()

  if (error) return { product: null, error: saveError(error) }
  revalidatePath('/products')
  return { product: data as Product, error: null }
}

// ------------------- DELETE -------------------
// Hard delete. Past sales keep their own snapshot of the product name and
// price (sales.product_id is ON DELETE SET NULL), so receipts and reports are
// unaffected. Errors are returned, not thrown — see the NOTE in pos/action.ts.
export async function deleteProducts(ids: string[]): Promise<{ deleted: number; error: string | null }> {
  if (ids.length === 0) return { deleted: 0, error: null }
  const supabase = await createClient()
  let deleted = 0
  // Chunked so a large selection doesn't build an over-long request URL.
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase
      .from('products')
      .delete()
      .in('id', ids.slice(i, i + 200))
      .select('id')
    if (error) {
      revalidatePath('/products')
      return { deleted, error: error.message }
    }
    deleted += data?.length ?? 0
  }
  revalidatePath('/products')
  return { deleted, error: null }
}

// ------------------- BULK EDIT -------------------

export interface RowEdit {
  id: string
  price: number
  cost: number
  barcode: string | null
  category_id: string | null
  is_active: boolean
}

export interface BatchEditResult {
  updated: number
  failed: number
  errors: string[]
}

// Each selected product gets its own values, not one value applied to all —
// still one server action call from the UI's perspective, but internally
// this is N individual updates since each row can genuinely differ.
export async function batchEditProducts(rows: RowEdit[]): Promise<BatchEditResult> {
  if (rows.length === 0) throw new Error('No products to update')
  const supabase = await createClient()

  let updated = 0
  const errors: string[] = []

  // A few at a time: one by one made a big edit wait on every round trip.
  const AT_ONCE = 10
  for (let i = 0; i < rows.length; i += AT_ONCE) {
    const results = await Promise.all(
      rows.slice(i, i + AT_ONCE).map(({ id, price, cost, barcode, category_id, is_active }) =>
        supabase.from('products').update({ price, cost, barcode, category_id, is_active }).eq('id', id)
      )
    )
    for (const { error } of results) {
      if (error) errors.push(saveError(error))
      else updated++
    }
  }

  revalidatePath('/products')
  return { updated, failed: errors.length, errors }
}

// ------------------- IMPORT -------------------
// Every sheet tab is its own category (auto-created if new). Price is optional —
// rows without one still import, just inactive, so barcode/name/volume aren't lost.

interface ProductImportRow {
  name: string
  sku?: string
  barcode?: string
  volume?: string
  price?: number
  cost?: number
  stocks?: number
  low_stock_threshold?: number
  is_active?: boolean
}

interface ImportResult {
  success: boolean
  message: string
  inserted: number
  updated: number
  skipped: number
  missing_price: number
  skippedRows: string[]
  categoriesCreated: string[]
}

export async function importProducts(formData: FormData): Promise<ImportResult> {
  const supabase = await createClient()
  const file = formData.get('file') as File
  if (!file) {
    return { success: false, message: 'No file uploaded', inserted: 0, updated: 0, skipped: 0, missing_price: 0, skippedRows: [], categoriesCreated: [] }
  }

  const buffer = await file.arrayBuffer()
  const workbook = XLSX.read(buffer, { type: 'array' })

  const mapKey = (key: string) => {
    const lower = key.toLowerCase().trim()
    if (['name', 'product name'].includes(lower)) return 'name'
    if (['sku', 'product code'].includes(lower)) return 'sku'
    if (['barcode', 'upc'].includes(lower)) return 'barcode'
    if (['volume', 'size', 'pack size'].includes(lower)) return 'volume'
    if (['price', 'selling price', 'unit price'].includes(lower)) return 'price'
    if (['cost', 'cost price', 'purchase price'].includes(lower)) return 'cost'
    if (['stocks', 'stock', 'quantity', 'qty'].includes(lower)) return 'stocks'
    if (['low_stock_threshold', 'threshold', 'alert level'].includes(lower)) return 'low_stock_threshold'
    if (['is_active', 'active', 'status'].includes(lower)) return 'is_active'
    return null
  }

  function normalizeRow(row: Record<string, unknown>): ProductImportRow {
    const mapped: Partial<Record<keyof ProductImportRow, string | number | boolean>> = {}
    for (const [key, value] of Object.entries(row)) {
      const mappedKey = mapKey(key)
      if (!mappedKey) continue
      if (value === undefined || value === null || String(value).trim() === '') continue
      const strVal = String(value).trim()
      if (['price', 'cost', 'stocks', 'low_stock_threshold'].includes(mappedKey)) {
        const num = parseFloat(strVal)
        if (!isNaN(num)) mapped[mappedKey as 'price'] = num
      } else if (mappedKey === 'is_active') {
        mapped.is_active = strVal.toLowerCase() === 'true' || value === 1 || strVal === '1'
      } else {
        mapped[mappedKey as 'name'] = strVal
      }
    }
    return mapped as ProductImportRow
  }

  const { data: existingCats } = await supabase.from('product_categories').select('id, name')
  const categoryMap = new Map<string, string>()
  existingCats?.forEach(c => categoryMap.set(c.name.toLowerCase(), c.id))
  const categoriesCreated: string[] = []

  async function getOrCreateCategoryId(name: string): Promise<string | null> {
    const key = name.toLowerCase()
    if (categoryMap.has(key)) return categoryMap.get(key)!
    const { data, error } = await supabase.from('product_categories').insert({ name }).select('id').single()
    if (error || !data) return null
    categoryMap.set(key, data.id)
    categoriesCreated.push(name)
    return data.id
  }

  // Read every existing product ONCE (paged — the API returns at most 1000
  // rows per request) and match import rows against them in memory. The old
  // version made 2–3 database calls per row, one after another; ~800 rows
  // took longer than Vercel's 300-second limit and the import was cut off.
  type ExistingProduct = { id: string; sku: string | null; barcode: string | null; name: string; volume: string | null; category_id: string | null }
  const existing: ExistingProduct[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('products')
      .select('id, sku, barcode, name, volume, category_id')
      .order('id')
      .range(from, from + 999)
    if (error) {
      return { success: false, message: `Could not read existing products: ${error.message}`, inserted: 0, updated: 0, skipped: 0, missing_price: 0, skippedRows: [], categoriesCreated }
    }
    existing.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }

  // Same product = same barcode, else same SKU, else same name + volume in the
  // same category. The last rule is what stops a re-import from duplicating
  // products that had no barcode/SKU in the file (their SKU is generated).
  const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  const identityKey = (categoryId: string | null, name: string, volume: string | null | undefined) =>
    `${categoryId ?? ''}|${norm(name)}|${norm(volume)}`
  const byBarcode = new Map<string, string>()
  const bySku = new Map<string, string>()
  const byIdentity = new Map<string, string>()
  const skuOfId = new Map<string, string | null>()
  for (const p of existing) {
    if (p.barcode) byBarcode.set(p.barcode, p.id)
    if (p.sku) bySku.set(p.sku, p.id)
    byIdentity.set(identityKey(p.category_id, p.name, p.volume), p.id)
    skuOfId.set(p.id, p.sku)
  }
  const usedSkus = new Set<string>(existing.map(p => p.sku).filter((s): s is string => !!s))

  function slug(s: string, max: number) {
    return s.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max)
  }
  function generateImportSku(category: string, name: string, volume?: string): string {
    const parts = [slug(category, 12), slug(name, 20)]
    if (volume) parts.push(slug(volume, 10))
    const base = parts.filter(Boolean).join('-') || 'ITEM'
    let candidate = base
    let n = 2
    while (usedSkus.has(candidate)) { candidate = `${base}-${n}`; n++ }
    usedSkus.add(candidate)
    return candidate
  }

  const results = { inserted: 0, updated: 0, skipped: 0, missing_price: 0 }
  const skippedRows: string[] = []

  type Payload = {
    name: string; sku: string; barcode: string | null; volume: string | null; category_id: string | null
    price: number; cost: number; stocks: number; low_stock_threshold: number; is_active: boolean
  }
  type Pending = { label: string; payload: Payload }
  // Keyed so a product listed twice in the file is written once (last row wins)
  // instead of colliding with itself on the unique barcode/SKU.
  const toInsert = new Map<string, Pending>()
  const toUpdate = new Map<string, Pending>() // key = existing product id
  const newByBarcode = new Map<string, string>()
  const barcodeOwner = new Map<string, { label: string; name: string; volume: string; display: string }>()
  const newBySku = new Map<string, string>()

  for (const sheetName of workbook.SheetNames) {
    const rawRows: Record<string, unknown>[] = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName])
    if (rawRows.length === 0) continue

    // Notes/report tabs (e.g. "Review", "Product Report") have no product
    // names at all. Skip them entirely so they don't become empty categories.
    if (!rawRows.some(r => normalizeRow(r).name)) {
      skippedRows.push(`[${sheetName}] no "name" column with values — whole tab ignored (not a product sheet)`)
      continue
    }

    const categoryId = await getOrCreateCategoryId(sheetName)

    for (const [index, rawRow] of rawRows.entries()) {
      const row = normalizeRow(rawRow)
      const label = `[${sheetName}] Row ${index + 2}`

      if (!row.name) {
        results.skipped++
        skippedRows.push(`${label}: missing name — skipped`)
        continue
      }

      const hasPrice = row.price !== undefined && row.price >= 0
      if (!hasPrice) results.missing_price++

      // Two DIFFERENT products (name or volume differ) sharing one barcode in
      // the file is almost always a typo. Keep both instead of letting the
      // later row overwrite the earlier one: the later row loses the barcode,
      // and the result says so. The same item listed twice is left alone and
      // simply merges below.
      let barcode = row.barcode || null
      if (barcode) {
        const owner = barcodeOwner.get(barcode)
        if (owner && (owner.name !== norm(row.name) || owner.volume !== norm(row.volume))) {
          skippedRows.push(`${label}: barcode ${barcode} is also on ${owner.label} ("${owner.display}") — imported "${row.name}" WITHOUT a barcode; fix it in the file`)
          barcode = null
        } else if (!owner) {
          barcodeOwner.set(barcode, { label, name: norm(row.name), volume: norm(row.volume), display: row.name })
        }
      }
      const existingId =
        (barcode && byBarcode.get(barcode)) ||
        (row.sku && bySku.get(row.sku)) ||
        byIdentity.get(identityKey(categoryId, row.name, row.volume)) ||
        null

      const sku = row.sku
        || (existingId ? skuOfId.get(existingId) : null)
        || generateImportSku(sheetName, row.name, row.volume)

      const payload: Payload = {
        name: row.name,
        sku,
        barcode,
        volume: row.volume || null,
        category_id: categoryId,
        price: hasPrice ? row.price! : 0,
        cost: row.cost ?? 0,
        stocks: row.stocks || 0,
        low_stock_threshold: row.low_stock_threshold || 5,
        is_active: hasPrice ? (row.is_active ?? true) : false,
      }

      if (existingId) {
        toUpdate.set(existingId, { label, payload })
        continue
      }

      // New product. If an earlier row in this same file already introduced
      // it (same barcode/SKU/name+volume), merge into that one.
      const ident = identityKey(categoryId, row.name, row.volume)
      const key =
        (barcode && newByBarcode.get(barcode)) ||
        (row.sku && newBySku.get(row.sku)) ||
        ident
      if (barcode) newByBarcode.set(barcode, key)
      if (row.sku) newBySku.set(row.sku, key)
      const prev = toInsert.get(key)
      if (prev) {
        skippedRows.push(`${label}: duplicate of ${prev.label} in this file — merged`)
        payload.sku = prev.payload.sku
      }
      toInsert.set(key, { label, payload })
    }
  }

  // Write in chunks: one request per few hundred rows instead of per row. If a
  // chunk is rejected (e.g. a barcode clash), retry that chunk row by row so
  // only the bad rows are skipped and the error says which ones.
  const CHUNK = 300
  async function writeChunks(items: Pending[], kind: 'insert' | 'update', ids?: string[]) {
    for (let i = 0; i < items.length; i += CHUNK) {
      const slice = items.slice(i, i + CHUNK)
      const rows = slice.map((it, j) => (kind === 'update' ? { id: ids![i + j], ...it.payload } : it.payload))
      const { error } = kind === 'update'
        ? await supabase.from('products').upsert(rows, { onConflict: 'id' })
        : await supabase.from('products').insert(rows)
      if (!error) {
        if (kind === 'update') results.updated += slice.length
        else results.inserted += slice.length
        continue
      }
      for (const [j, row] of rows.entries()) {
        const { error: rowError } = kind === 'update'
          ? await supabase.from('products').upsert(row, { onConflict: 'id' })
          : await supabase.from('products').insert(row)
        if (!rowError) {
          if (kind === 'update') results.updated++
          else results.inserted++
        } else {
          results.skipped++
          skippedRows.push(`${slice[j].label}: ${kind} failed — ${rowError.message}`)
        }
      }
    }
  }

  const updates = [...toUpdate.entries()]
  await writeChunks(updates.map(([, v]) => v), 'update', updates.map(([id]) => id))
  await writeChunks([...toInsert.values()], 'insert')

  const messageParts = [
    `✅ Import complete: ${results.inserted} inserted, ${results.updated} updated, ${results.skipped} skipped`,
  ]
  if (categoriesCreated.length > 0) messageParts.push(`New categories created: ${categoriesCreated.join(', ')}`)
  if (results.missing_price > 0) {
    messageParts.push(`⚠️ ${results.missing_price} product(s) had no price — imported but marked inactive. Use Bulk edit to price them.`)
  }

  revalidatePath('/products')
  return { success: true, message: messageParts.join('\n'), ...results, skippedRows, categoriesCreated }
}

// ------------------- EXPORT -------------------
// No product_batches table in V2 — plain product export only.
export async function exportProducts() {
  const supabase = await createClient()
  const { data: products, error } = await supabase
    .from('products')
    .select('name, sku, barcode, volume, price, cost, stocks, low_stock_threshold, is_active, product_categories(name)')
    .order('name')

  if (error) throw new Error('Failed to fetch products')

  const flat = (products ?? []).map(p => ({
    name: p.name,
    sku: p.sku,
    barcode: p.barcode,
    volume: p.volume,
    category: (p.product_categories as unknown as { name: string } | null)?.name ?? '',
    price: p.price,
    cost: p.cost,
    stocks: p.stocks,
    low_stock_threshold: p.low_stock_threshold,
    is_active: p.is_active,
  }))

  const worksheet = XLSX.utils.json_to_sheet(flat)
  return XLSX.utils.sheet_to_csv(worksheet)
}