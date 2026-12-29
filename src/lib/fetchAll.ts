const PAGE = 1000;
/** Keeps an `.in()` list short enough for the request address. */
const IDS = 200;

type Result<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

/** Reads every row. Supabase returns at most 1,000 per request, so give the query a stable order. */
export async function fetchAll<T>(page: (from: number, to: number) => Result<unknown>) {
  const rows: T[] = [];
  for (;;) {
    const { data, error } = await page(rows.length, rows.length + PAGE - 1);
    if (error) return { data: rows, error };
    rows.push(...((data ?? []) as T[]));
    if ((data?.length ?? 0) < PAGE) return { data: rows, error: null };
  }
}

/** Runs an `.in()` query in groups, for lists too long for one request. */
export async function fetchByIds<T>(ids: string[], query: (group: string[]) => Result<unknown>) {
  const unique = [...new Set(ids)];
  const rows: T[] = [];
  for (let i = 0; i < unique.length; i += IDS) {
    const { data, error } = await query(unique.slice(i, i + IDS));
    if (error) return { data: rows, error };
    rows.push(...((data ?? []) as T[]));
  }
  return { data: rows, error: null };
}
