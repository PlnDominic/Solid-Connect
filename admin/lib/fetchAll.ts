const PAGE = 1000;

/** Reads every row up to `max`. Supabase returns at most 1,000 per request. */
export async function fetchAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  max = Number.POSITIVE_INFINITY,
): Promise<{ data: T[]; error: { message: string } | null }> {
  const rows: T[] = [];
  while (rows.length < max) {
    const { data, error } = await page(rows.length, Math.min(rows.length + PAGE, max) - 1);
    if (error) return { data: rows, error };
    if (!data?.length) break;
    rows.push(...data);
  }
  return { data: rows, error: null };
}
