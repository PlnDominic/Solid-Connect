import { asProfile, PROFILE_COLUMNS } from './profileColumns';
import { useQuery } from '@tanstack/react-query';
import { matchAreaName } from '../lib/areaCoords';
import { coordsForArea, searchProvidersGeo } from './location';
import { isApiConfigured } from '../lib/api';
import { supabase } from '../lib/supabase';
import type { Category, Profile } from '../types/database';

/** Categories offered for new selection (job posting, provider category
 * picker, signup). Archived categories (active = false) are excluded -
 * they stay fully intact for existing providers/jobs/requests that
 * already reference them, they just aren't offered as a new choice. */
export function useCategories() {
  return useQuery({
    queryKey: ['categories'],
    queryFn: async (): Promise<Category[]> => {
      const { data, error } = await supabase.from('categories').select('*').eq('active', true).order('sort_order');
      if (error) throw error;
      return data ?? [];
    },
    staleTime: Infinity,
  });
}

/** "Top rated nearby" on the customer home screen. */
export function useTopProviders() {
  return useQuery({
    queryKey: ['providers', 'top-rated'],
    queryFn: async (): Promise<Profile[]> => {
      const { data, error } = await supabase
        .from('profiles')
        .select(PROFILE_COLUMNS)
        .eq('role', 'provider')
        .is('suspended_at', null)
        .order('provider_rating', { ascending: false })
        .limit(3);
      if (error) throw error;
      return (data ?? []).map(asProfile);
    },
  });
}


/** All providers, optionally filtered by category and/or area. Uses Nest geo search when API + area coords exist.
 * `options.limit` caps rows fetched (browse screens paginate locally beyond that). */
export function useAllProviders(
  categoryName?: string | null,
  areaNeedle?: string | null,
  options?: { limit?: number; enabled?: boolean },
) {
  const limit = options?.limit;
  return useQuery({
    queryKey: ['providers', 'all', categoryName ?? null, areaNeedle ?? null, isApiConfigured(), limit ?? null],
    enabled: options?.enabled ?? true,
    queryFn: async (): Promise<Profile[]> => {
      const areaName = areaNeedle?.trim() ? matchAreaName(areaNeedle) : null;
      const coords = areaName ? coordsForArea(areaName) : null;

      if (coords && isApiConfigured()) {
        const geo = await searchProvidersGeo({
          lng: coords.lng,
          lat: coords.lat,
          category: categoryName ?? undefined,
        });
        if (geo) return geo;
      }

      let categoryId: string | null = null;
      if (categoryName) {
        const { data: cat } = await supabase
          .from('categories')
          .select('id')
          .eq('name', categoryName)
          .maybeSingle();
        categoryId = cat?.id ?? null;
      }

      // The category is matched by a join, so one request covers any number
      // of providers (a list of ids is cut off and makes the address too long).
      let query = supabase
        .from('profiles')
        .select(categoryId ? `${PROFILE_COLUMNS}, provider_categories!inner(category_id)` : PROFILE_COLUMNS)
        .eq('role', 'provider')
        .is('suspended_at', null)
        .order('provider_rating', { ascending: false })
        .limit(limit ?? 1000);

      if (categoryId) {
        query = query.eq('provider_categories.category_id', categoryId);
      } else if (categoryName) {
        // Fallback for joined labels like "Plumbing · Electrical"
        query = query.ilike('provider_category', `%${categoryName}%`);
      }

      const { data, error } = await query;
      if (error) throw error;
      let rows = (data ?? []).map(asProfile);
      if (areaNeedle?.trim()) {
        const needle = areaNeedle.trim().toLowerCase();
        rows = [...rows].sort((a, b) => {
          const aHit = (a.area ?? '').toLowerCase().includes(needle) ? 1 : 0;
          const bHit = (b.area ?? '').toLowerCase().includes(needle) ? 1 : 0;
          if (aHit !== bHit) return bHit - aHit;
          return b.provider_rating - a.provider_rating;
        });
      }
      return rows;
    },
  });
}

/** Resolves a small, ordered list of provider ids (e.g. "recently viewed",
 * see useRecentlyViewedProviders) into full profiles, in that same
 * most-recent-first order - a plain .in() query doesn't preserve order,
 * so this re-sorts the result against the id list itself afterward. */
export function useProvidersByIds(providerIds: string[]) {
  return useQuery({
    queryKey: ['providers', 'byIds', providerIds],
    queryFn: async (): Promise<Profile[]> => {
      const { data, error } = await supabase.from('profiles').select(PROFILE_COLUMNS).in('id', providerIds);
      if (error) throw error;
      const byId = new Map((data ?? []).map(asProfile).map((p) => [p.id, p]));
      return providerIds.map((id) => byId.get(id)).filter((p): p is Profile => !!p);
    },
    enabled: providerIds.length > 0,
  });
}

export function useProvider(providerId: string | null | undefined, options?: { directoryOnly?: boolean }) {
  return useQuery({
    queryKey: options?.directoryOnly ? ['provider', providerId, 'directory'] : ['provider', providerId],
    queryFn: async (): Promise<Profile | null> => {
      let query = supabase.from('profiles').select(PROFILE_COLUMNS).eq('id', providerId as string);
      if (options?.directoryOnly) {
        query = query.eq('role', 'provider').is('suspended_at', null);
      }
      const { data, error } = await query.maybeSingle();
      if (error) throw error;
      return data ? asProfile(data) : null;
    },
    enabled: !!providerId,
  });
}
