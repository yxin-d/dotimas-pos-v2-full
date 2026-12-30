'use server'

import { createClient } from '@/lib/supabase/server'
import { receiptIdRange } from '@/lib/sales/receipt-range'

// NOTE on error handling: this deliberately RETURNS errors instead of
// throwing them. Next.js redacts the message of anything thrown out of a
// 'use server' action in production builds (you just get a generic "Server
// Components render" digest on the client) — so a legitimate, helpful
// message like "This sale is already voided" was getting silently
// swallowed and replaced with that scary generic error box. Returning
// { error } as normal data sidesteps that redaction entirely.

// Accepts either a full invoice UUID or the short receipt number shown on the
// printed slip (first 8 chars) — resolves to the real invoice before voiding.
export async function voidSale(receiptNoOrId: string, reason: string): Promise<{ error: string | null }> {
  const supabase = await createClient()

  const range = receiptIdRange(receiptNoOrId)
  if (!range) return { error: 'That is not a valid receipt number — it only has digits and the letters A to F' }

  const { data, error: findError } = await supabase
    .from('sale_invoice')
    .select('id')
    .gte('id', range.from)
    .lte('id', range.to)
    .limit(2)

  if (findError) return { error: findError.message }
  if (!data || data.length === 0) return { error: 'No sale found with that receipt number' }
  if (data.length > 1) return { error: 'That receipt number matches more than one sale — use the full receipt number' }

  const { error } = await supabase.rpc('void_sale', {
    p_invoice_id: data[0].id,
    p_reason: reason,
  })
  if (error) return { error: error.message }
  return { error: null }
}
