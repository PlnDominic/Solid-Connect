import { NextRequest } from 'next/server';
import { requireAdmin } from '../../../../lib/admin';
import { createServerSupabase } from '../../../../lib/supabase';
import { fetchAll } from '../../../../lib/fetchAll';
import { toCsv, csvResponse } from '../../../../lib/csv';
import { idMatchClause, idsByContact, withContacts } from '../../../../lib/phones';

const sanitizeForFilter = (s: string) => s.replace(/[,()%_]/g, ' ').trim();

export async function GET(request: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return new Response('Forbidden', { status: 403 });

  const q = request.nextUrl.searchParams.get('q');
  const term = q ? sanitizeForFilter(q) : '';
  const supabase = await createServerSupabase();
  const contactMatch = term ? idMatchClause(await idsByContact(supabase, term)) : '';

  const { data, error } = await fetchAll((from, to) => {
    let query = supabase
      .from('profiles')
      .select('id, full_name, area, created_at')
      .eq('role', 'customer')
      .order('created_at', { ascending: false })
      .order('id')
      .range(from, to);
    if (term) query = query.or(`full_name.ilike.%${term}%,area.ilike.%${term}%${contactMatch}`);

    return query;
  }, 5000);
  if (error) return new Response(error.message, { status: 500 });

  const csv = toCsv(['full_name', 'email', 'phone', 'area', 'created_at'], await withContacts(supabase, data));
  return csvResponse('customers.csv', csv);
}
