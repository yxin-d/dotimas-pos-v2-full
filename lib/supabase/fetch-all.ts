// The Supabase API returns at most 1000 rows per request and cuts the rest off
// WITHOUT an error, so totals computed from one request can be silently short.
// This keeps asking for the next page until everything has arrived.
//
// The query must have a stable, unique order (end it with .order('id')),
// otherwise pages can overlap.

const PAGE = 1000

interface PageResult<T> {
  data: T[] | null
  error: { message: string } | null
}

export async function fetchAll<T>(
  page: (from: number, to: number) => PromiseLike<PageResult<T>>
): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1)
    if (error) throw new Error(error.message)
    rows.push(...(data ?? []))
    if (!data || data.length < PAGE) return rows
  }
}
