import { createClient } from '@/lib/supabase/client'

export interface SaleItem {
  product_id: string | null
  product_name: string
  qty: number
  /** The price actually charged. Overrides the catalog price on the server. */
  custom_price: number
}

export interface SalePayload {
  customerId: string | null
  isCredit: boolean
  payments: { method: 'cash' | 'gcash' | 'maya'; amount: number }[]
  items: SaleItem[]
  /** Generated on the device. Re-sending the same id is a no-op on the server. */
  invoiceId: string
}

/**
 * Records a sale by calling complete_sale() straight from the browser. The
 * function checks the login itself, so going through a Vercel server action
 * first only added a network hop to every checkout.
 */
export async function submitSale(payload: SalePayload): Promise<{ invoiceId: string | null; error: string | null }> {
  const { data, error } = await createClient().rpc('complete_sale', {
    p_customer_id: payload.customerId,
    p_payments: payload.payments,
    p_is_credit: payload.isCredit,
    p_items: payload.items,
    p_invoice_id: payload.invoiceId,
  })
  if (!error) return { invoiceId: data as string, error: null }
  if (/failed to fetch|networkerror|load failed/i.test(error.message)) {
    // Keep the window open: retrying from it re-sends the same invoice id.
    return { invoiceId: null, error: 'No connection. Keep this window open and tap Confirm again — the sale won’t be recorded twice.' }
  }
  return { invoiceId: null, error: error.message }
}
