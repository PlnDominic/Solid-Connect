import type { RequestsService } from '../requests/requests.service';
import type { SupabaseService } from '../supabase/supabase.service';
import type { UsersService } from '../users/users.service';
import { OrganizationsService } from './organizations.service';

describe('OrganizationsService.get', () => {
  it('returns members with their public profile fields only', async () => {
    const selects: Record<string, string> = {};
    const from = (table: string) => {
      const query = {
        select: (columns: string) => {
          selects[table] = columns;
          return query;
        },
        eq: () => query,
        order: () => query,
        limit: () => Promise.resolve({ data: [] }),
        maybeSingle: () =>
          Promise.resolve({
            data: { id: 'x', profile_id: 'u', role: 'owner' },
            error: null,
          }),
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: [] }).then(resolve),
      };
      return query;
    };
    const service = new OrganizationsService(
      { client: { from } } as unknown as SupabaseService,
      {} as UsersService,
      {} as RequestsService,
    );

    await service.get('org', 'u');

    expect(selects.organization_members).toContain(
      'profiles(id, full_name, initials)',
    );
  });
});
