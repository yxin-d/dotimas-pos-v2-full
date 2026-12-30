/**
 * Turns a receipt number (the first characters of an invoice id, as printed on
 * the slip) into the lowest and highest invoice id that start with it. Ids are
 * uuid columns: LIKE/ILIKE doesn't work on them, but a range does, and it uses
 * the primary key index. Returns null if it isn't a valid receipt number.
 */
export function receiptIdRange(receiptNo: string): { from: string; to: string } | null {
  const hex = receiptNo.replace(/[#\s-]/g, '').toLowerCase()
  if (!/^[0-9a-f]{4,32}$/.test(hex)) return null
  const uuid = (h: string) => h.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
  return { from: uuid(hex.padEnd(32, '0')), to: uuid(hex.padEnd(32, 'f')) }
}
