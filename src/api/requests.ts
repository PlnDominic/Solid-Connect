import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, isApiConfigured } from '../lib/api';
import { useRealtimeInvalidate } from '../hooks/useRealtimeInvalidate';
import { supabase } from '../lib/supabase';
import { fetchAll, fetchByIds } from '../lib/fetchAll';
import { compressImage } from '../lib/imageCompression';
import type { BadgeKind, Profile, Quote, ServiceRequest } from '../types/database';

export interface RequestWithQuotes extends ServiceRequest {
  quotes: Quote[];
}

export type FeedItem = ServiceRequest & {
  myQuote: Quote | null;
  matchScore?: number;
  distanceMeters?: number | null;
};

/** Open request statuses that belong on the customer Requests feed. */
const ACTIVE_REQUEST_STATUSES = [
  'open',
  'matching',
  'quoted',
  'awaiting_provider',
  'rejected',
] as const;

export function useMyActiveRequests(customerId: string | null) {
  const query = useQuery({
    queryKey: ['myActiveRequest', customerId],
    queryFn: async (): Promise<RequestWithQuotes[]> => {
      const { data, error } = await supabase
        .from('service_requests')
        .select('*, quotes(*)')
        .eq('customer_id', customerId as string)
        .in('status', [...ACTIVE_REQUEST_STATUSES])
        .eq('quotes.status', 'sent')
        .order('created_at', { ascending: false })
        .order('price', { referencedTable: 'quotes', ascending: true });
      if (error) throw error;
      return data ?? [];
    },
    enabled: !!customerId,
  });

  // A provider accepting/rejecting/quoting updates this request row directly.
  useRealtimeInvalidate({
    channel: `my_active_request:${customerId}`,
    table: 'service_requests',
    filter: customerId ? `customer_id=eq.${customerId}` : undefined,
    queryKeys: [['myActiveRequest', customerId]],
    enabled: !!customerId,
  });
  useRealtimeInvalidate({
    channel: `my_active_request_quotes:${customerId}`,
    table: 'quotes',
    queryKeys: [['myActiveRequest', customerId]],
    enabled: !!customerId && Boolean(query.data?.length),
  });

  return query;
}

export async function uploadRequestPhoto(customerId: string, imageUri: string): Promise<string> {
  const compressedUri = await compressImage(imageUri);
  const response = await fetch(compressedUri);
  const arrayBuffer = await response.arrayBuffer();
  const path = `${customerId}/${Date.now()}.jpg`;
  const { error: uploadError } = await supabase.storage
    .from('request-photos')
    .upload(path, arrayBuffer, { contentType: 'image/jpeg' });
  if (uploadError) throw uploadError;
  const { data: publicUrl } = supabase.storage.from('request-photos').getPublicUrl(path);
  return publicUrl.publicUrl;
}

export function useCreateRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      customerId: string;
      categoryId: string;
      categoryLabel: string;
      description: string;
      budget: number;
      locationLabel: string;
      photoUris?: string[];
      preferredProviderId?: string;
      /** The appointment the customer picked from the provider's open slots. */
      preferredTime?: Date;
      jobPostHire?: { postId: string; interestId: string; attemptId: string };
    }) => {
      const photos: string[] = [];
      for (const uri of input.photoUris ?? []) {
        photos.push(await uploadRequestPhoto(input.customerId, uri));
      }

      if (input.jobPostHire) {
        const { data, error } = await supabase.rpc('send_job_post_request', {
          p_attempt_id: input.jobPostHire.attemptId,
          p_post_id: input.jobPostHire.postId,
          p_interest_id: input.jobPostHire.interestId,
          p_category_id: input.categoryId,
          p_description: input.description,
          p_budget: input.budget,
          p_location_label: input.locationLabel,
          p_photos: photos,
          p_preferred_time: input.preferredTime?.toISOString() ?? null,
        });
        if (error) throw error;
        return { ...(data as ServiceRequest), matchedCount: 1 };
      }

      if (isApiConfigured()) {
        const res = await apiFetch<{
          data: { request: ServiceRequest; matchedCount: number };
          meta: { matchedCount: number };
        }>('/api/v1/requests', {
          method: 'POST',
          body: JSON.stringify({
            categoryId: input.categoryId,
            categoryLabel: input.categoryLabel,
            description: input.description,
            photos,
            budget: input.budget,
            budgetMin: input.budget,
            budgetMax: input.budget,
            locationLabel: input.locationLabel,
            ...(input.preferredProviderId
              ? { preferredProviderId: input.preferredProviderId }
              : {}),
            ...(input.preferredTime ? { preferredTime: input.preferredTime.toISOString() } : {}),
          }),
        });
        return {
          ...res.data.request,
          matchedCount: res.meta.matchedCount ?? res.data.matchedCount,
        };
      }

      const isDirect = Boolean(input.preferredProviderId);
      const { data, error } = await supabase
        .from('service_requests')
        .insert({
          customer_id: input.customerId,
          category_id: input.categoryId,
          category_label: input.categoryLabel,
          description: input.description,
          photos,
          budget_min: input.budget,
          budget_max: input.budget,
          customer_budget: input.budget,
          location_label: input.locationLabel,
          preferred_provider_id: input.preferredProviderId ?? null,
          ...(input.preferredTime
            ? { preferred_time: input.preferredTime.toISOString(), urgency: 'scheduled' }
            : {}),
          request_mode: isDirect ? 'DIRECT' : 'GENERAL',
          status: isDirect ? 'awaiting_provider' : 'matching',
        })
        .select('*')
        .single();
      if (error) throw error;

      if (input.preferredProviderId) {
        await supabase.from('request_opportunities').insert({
          request_id: data.id,
          provider_id: input.preferredProviderId,
          score: 100,
          status: 'NOTIFIED',
        });
      }

      return { ...(data as ServiceRequest), matchedCount: input.preferredProviderId ? 1 : 0 };
    },
    onSuccess: (request) => {
      queryClient.invalidateQueries({ queryKey: ['myActiveRequest', request.customer_id] });
      queryClient.invalidateQueries({ queryKey: ['feedRequests'] });
      queryClient.invalidateQueries({ queryKey: ['jobPosts'] });
    },
  });
}

export function useRequestOpportunities(requestId: string | null) {
  const query = useQuery({
    queryKey: ['requestOpportunities', requestId],
    enabled: !!requestId && isApiConfigured(),
    queryFn: async () => {
      const res = await apiFetch<{ data: unknown[]; meta: { count: number } }>(
        `/api/v1/requests/${requestId}/opportunities`,
      );
      return { items: res.data, count: res.meta.count ?? res.data.length };
    },
  });

  useRealtimeInvalidate({
    channel: `request_opportunities:${requestId}`,
    table: 'request_opportunities',
    filter: requestId ? `request_id=eq.${requestId}` : undefined,
    queryKeys: [['requestOpportunities', requestId]],
    enabled: !!requestId,
  });

  return query;
}

/** A single request by id - shared by the customer's Matching screen and the
 * provider's Request Detail screen, so realtime here is what keeps a direct
 * request's status (awaiting_provider/accepted/rejected) in sync between
 * the two of them without either side polling or manually refreshing. */
export function useServiceRequest(requestId: string | null | undefined) {
  const query = useQuery({
    queryKey: ['serviceRequest', requestId],
    queryFn: async (): Promise<ServiceRequest | null> => {
      const { data, error } = await supabase
        .from('service_requests')
        .select('*')
        .eq('id', requestId as string)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
    enabled: !!requestId,
  });

  useRealtimeInvalidate({
    channel: `service_request:${requestId}`,
    table: 'service_requests',
    filter: requestId ? `id=eq.${requestId}` : undefined,
    queryKeys: [['serviceRequest', requestId]],
    enabled: !!requestId,
  });

  return query;
}

/** Provider feed: Nest opportunities when API configured; else legacy open-request list. */
export function useFeedRequests(myProviderId: string | null) {
  const query = useQuery({
    queryKey: ['feedRequests', myProviderId, isApiConfigured()],
    queryFn: async (): Promise<FeedItem[]> => {
      if (isApiConfigured()) {
        const res = await apiFetch<{
          data: Array<{
            score: number;
            distance_meters: number | null;
            myQuote: Quote | null;
            request: ServiceRequest | null;
          }>;
        }>('/api/v1/feed/opportunities');
        return (res.data ?? [])
          .filter((row) => row.request)
          .map((row) => ({
            ...(row.request as ServiceRequest),
            myQuote: row.myQuote,
            matchScore: row.score,
            distanceMeters: row.distance_meters,
          }));
      }

      const [{ data: me }, { data: requests, error }] = await Promise.all([
        supabase
          .from('profiles')
          .select('provider_category,area')
          .eq('id', myProviderId as string)
          .maybeSingle() as unknown as Promise<{ data: Pick<Profile, 'provider_category' | 'area'> | null }>,
        supabase
          .from('service_requests')
          .select('*')
          .in('status', ['open', 'matching', 'quoted'])
          .order('created_at', { ascending: false })
          .limit(40),
      ]);
      if (error) throw error;
      if (!requests?.length) return [];

      // Unlike the Nest feed (which reads request_opportunities directly
      // and already excludes DISMISSED - see api/src/requests/requests.
      // service.ts providerFeed), this fallback queries service_requests
      // itself, so a dismissal needs to be filtered back out here.
      const ids = requests.map((r) => r.id);
      const [{ data: dismissed }, { data: myQuotes, error: qErr }] = await Promise.all([
        supabase
          .from('request_opportunities')
          .select('request_id')
          .eq('provider_id', myProviderId as string)
          .eq('status', 'DISMISSED')
          .in('request_id', ids),
        supabase.from('quotes').select('*').eq('provider_id', myProviderId as string).in('request_id', ids),
      ]);
      const dismissedIds = new Set((dismissed ?? []).map((d) => d.request_id));
      if (qErr) throw qErr;
      const byRequest = new Map((myQuotes ?? []).map((q) => [q.request_id, q]));

      const trade = (me?.provider_category ?? '').toLowerCase();
      const areaNeedle = (me?.area ?? '').split(',')[0]?.trim().toLowerCase() ?? '';
      const trades = trade
        .split('·')
        .map((t) => t.trim())
        .filter(Boolean);

      return requests
        .filter((r) => !r.preferred_provider_id || r.preferred_provider_id === myProviderId)
        .filter((r) => !dismissedIds.has(r.id))
        .map((r) => ({ ...r, myQuote: byRequest.get(r.id) ?? null }))
        .sort((a, b) => {
          const score = (r: ServiceRequest) => {
            let s = 0;
            const label = (r.category_label ?? '').toLowerCase();
            const loc = (r.location_label ?? '').toLowerCase();
            if (trades.length && trades.some((t) => label.includes(t))) s += 30;
            else if (trade && label.includes(trade)) s += 30;
            if (areaNeedle && loc.includes(areaNeedle)) s += 20;
            s += new Date(r.created_at).getTime() / 1e12;
            return s;
          };
          return score(b) - score(a);
        })
        .slice(0, 20);
    },
    enabled: !!myProviderId,
  });

  useRealtimeInvalidate({
    channel: `feed_requests:${myProviderId}`,
    table: 'request_opportunities',
    filter: myProviderId ? `provider_id=eq.${myProviderId}` : undefined,
    queryKeys: [['feedRequests', myProviderId]],
    enabled: !!myProviderId,
  });

  return query;
}

export type ProviderRequestStatus =
  | 'awaiting_response'
  | 'quote_sent'
  | 'quote_accepted'
  | 'quote_declined'
  | 'direct_declined';

export type ProviderRequestHistoryItem = {
  request: ServiceRequest;
  myStatus: ProviderRequestStatus;
  price: number | null;
  updatedAt: string;
};

/**
 * Every request this provider has ever responded to, win or lose - the
 * Feed only ever shows what's still live (open/matching/quoted), so once
 * a customer picks a different provider the request just disappears from
 * it with no record of the outcome. Combines two sources: this
 * provider's own quotes (covers sent/accepted/declined-because-they-lost,
 * and an accepted DIRECT request too - accept_direct_request inserts an
 * already-accepted quote row) and the DIRECT requests they've rejected or
 * not yet answered, which never get a quote row at all.
 */
export function useProviderRequestHistory(providerId: string | null) {
  return useQuery({
    queryKey: ['providerRequestHistory', providerId],
    queryFn: async (): Promise<ProviderRequestHistoryItem[]> => {
      const { data: quotes, error: quotesError } = await fetchAll<Quote>((from, to) =>
        supabase
          .from('quotes')
          .select('*')
          .eq('provider_id', providerId as string)
          .order('created_at', { ascending: false })
          .order('id')
          .range(from, to),
      );
      if (quotesError) throw quotesError;

      const { data: directRows, error: directError } = await supabase
        .from('service_requests')
        .select('*')
        .eq('preferred_provider_id', providerId as string)
        .in('status', ['awaiting_provider', 'rejected'])
        .order('created_at', { ascending: false });
      if (directError) throw directError;

      const requestIds = Array.from(
        new Set([...(quotes ?? []).map((q) => q.request_id), ...(directRows ?? []).map((r) => r.id)]),
      );
      if (!requestIds.length) return [];

      const { data: requests, error: requestsError } = await fetchByIds<ServiceRequest>(requestIds, (ids) =>
        supabase.from('service_requests').select('*').in('id', ids),
      );
      if (requestsError) throw requestsError;
      const requestById = new Map((requests ?? []).map((r) => [r.id, r as ServiceRequest]));

      const items: ProviderRequestHistoryItem[] = [];
      for (const q of quotes ?? []) {
        const request = requestById.get(q.request_id);
        if (!request) continue;
        items.push({
          request,
          myStatus: q.status === 'accepted' ? 'quote_accepted' : q.status === 'declined' ? 'quote_declined' : 'quote_sent',
          price: q.price,
          updatedAt: q.updated_at ?? q.created_at,
        });
      }
      for (const r of directRows ?? []) {
        items.push({
          request: r as ServiceRequest,
          myStatus: r.status === 'rejected' ? 'direct_declined' : 'awaiting_response',
          price: r.customer_budget ?? r.budget_min ?? null,
          updatedAt: r.created_at,
        });
      }
      return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    enabled: !!providerId,
  });
}

/**
 * Records a provider explicitly passing on a general/broadcast
 * opportunity (as opposed to a DIRECT request, which already required a
 * reason via reject_direct_request) - a plain data write with no other
 * business logic, so it goes straight to the dismiss_opportunity RPC
 * either way rather than branching on isApiConfigured(). The Nest feed
 * (providerFeed) and the Supabase-direct fallback both already filter out
 * DISMISSED rows, so this alone is enough to drop it from the feed.
 */
export function useDismissOpportunity() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { requestId: string; providerId: string; reason?: string }) => {
      const { error } = await supabase.rpc('dismiss_opportunity', {
        p_request_id: input.requestId,
        p_provider_id: input.providerId,
        p_reason: input.reason ?? null,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['feedRequests'] });
    },
  });
}

export function useSendQuote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      requestId: string;
      providerId: string;
      price: number;
      etaLabel: string;
      badgeLabel: string;
      badgeKind: BadgeKind;
      note?: string;
      /** Optional breakdown; must add up to `price` (checked in the database too). */
      items?: { label: string; amount: number }[];
      /** The start time the provider proposes, an ISO string. */
      proposedStart?: string | null;
    }) => {
      if (isApiConfigured()) {
        return apiFetch<{ data: Quote }>('/api/v1/quotes', {
          method: 'POST',
          body: JSON.stringify({
            requestId: input.requestId,
            price: input.price,
            etaLabel: input.etaLabel,
            note: input.note,
            items: input.items ?? [],
            proposedStart: input.proposedStart ?? null,
          }),
        }).then((r) => r.data);
      }

      const { data, error } = await supabase
        .from('quotes')
        .insert({
          request_id: input.requestId,
          provider_id: input.providerId,
          price: input.price,
          eta_label: input.etaLabel,
          badge_label: input.badgeLabel,
          badge_kind: input.badgeKind,
          note: input.note ?? '',
          items: input.items ?? [],
          proposed_start: input.proposedStart ?? null,
        })
        .select('*')
        .single();
      if (error) throw error;
      // The request is marked quoted by a database trigger on quote insert
      // (0069); app users can't update requests directly (0079).
      await supabase
        .from('request_opportunities')
        .update({ status: 'QUOTED' })
        .eq('request_id', input.requestId)
        .eq('provider_id', input.providerId);
      return data as Quote;
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ['feedRequests', vars.providerId] });
      queryClient.invalidateQueries({ queryKey: ['myActiveRequest'] });
      queryClient.invalidateQueries({ queryKey: ['providerQuoteStats', vars.providerId] });
      queryClient.invalidateQueries({ queryKey: ['providerRequestHistory', vars.providerId] });
    },
  });
}

/** A provider's own quoting scorecard for the Feed hero - acceptance rate
 * and average response time, computed from their own quote history. Two
 * queries rather than one nested select (quotes joined to the requests
 * they're for) to sidestep depending on Supabase's foreign-table select
 * syntax resolving correctly for this relationship. */
export function useProviderQuoteStats(providerId: string | null) {
  return useQuery({
    queryKey: ['providerQuoteStats', providerId],
    queryFn: async (): Promise<{ total: number; acceptanceRate: number | null; avgResponseMins: number | null }> => {
      // The database adds these up (0095), for the signed-in provider only.
      const { data: session } = await supabase.auth.getSession();
      if (session.session?.user?.id === providerId) {
        const summary = await supabase.rpc('my_quote_stats');
        if (!summary.error) {
          const row = (summary.data as { total: number; acceptance_rate: number | null; avg_response_mins: number | null }[])[0];
          return {
            total: row?.total ?? 0,
            acceptanceRate: row?.acceptance_rate ?? null,
            avgResponseMins: row?.avg_response_mins ?? null,
          };
        }
        if (summary.error.code !== 'PGRST202') throw summary.error;
      }

      // Database not migrated to 0095 yet.
      const { data: quotes, error } = await fetchAll<Pick<Quote, 'status' | 'created_at' | 'request_id'>>((from, to) =>
        supabase
          .from('quotes')
          .select('status, created_at, request_id')
          .eq('provider_id', providerId as string)
          .order('id')
          .range(from, to),
      );
      if (error) throw error;
      const rows = quotes ?? [];
      if (!rows.length) return { total: 0, acceptanceRate: null, avgResponseMins: null };

      const { data: sourceRequests } = await fetchByIds<Pick<ServiceRequest, 'id' | 'created_at'>>(
        rows.map((r) => r.request_id),
        (ids) => supabase.from('service_requests').select('id, created_at').in('id', ids),
      );
      const requestCreatedById = new Map((sourceRequests ?? []).map((r) => [r.id, r.created_at]));

      const accepted = rows.filter((r) => r.status === 'accepted').length;
      const responseMins = rows
        .map((r) => {
          const requestCreated = requestCreatedById.get(r.request_id);
          if (!requestCreated) return null;
          const mins = (new Date(r.created_at).getTime() - new Date(requestCreated).getTime()) / 60000;
          return mins >= 0 ? mins : null;
        })
        .filter((n): n is number => n != null);

      return {
        total: rows.length,
        acceptanceRate: Math.round((accepted / rows.length) * 100),
        avgResponseMins: responseMins.length
          ? Math.round(responseMins.reduce((a, b) => a + b, 0) / responseMins.length)
          : null,
      };
    },
    enabled: !!providerId,
  });
}

export function useAcceptDirectRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (requestId: string) => {
      if (!isApiConfigured()) {
        const { data: session } = await supabase.auth.getSession();
        const providerId = session.session?.user?.id;
        if (!providerId) throw new Error('Not signed in');
        const { data, error } = await supabase.rpc('accept_direct_request', {
          p_request_id: requestId,
          p_provider_id: providerId,
        });
        if (error) throw error;
        return data;
      }
      return apiFetch<{ data: { job: { id: string } } }>(`/api/v1/requests/${requestId}/accept-direct`, {
        method: 'POST',
        body: '{}',
      }).then((r) => r.data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['feedRequests'] });
      queryClient.invalidateQueries({ queryKey: ['myActiveRequest'] });
      queryClient.invalidateQueries({ queryKey: ['jobs'] });
      queryClient.invalidateQueries({ queryKey: ['providerRequestHistory'] });
    },
  });
}

export function useRejectDirectRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { requestId: string; reason: string }) => {
      if (!isApiConfigured()) {
        const { data: session } = await supabase.auth.getSession();
        const providerId = session.session?.user?.id;
        if (!providerId) throw new Error('Not signed in');
        const { data, error } = await supabase.rpc('reject_direct_request', {
          p_request_id: input.requestId,
          p_provider_id: providerId,
          p_reason: input.reason,
        });
        if (error) throw error;
        return data;
      }
      return apiFetch(`/api/v1/requests/${input.requestId}/reject-direct`, {
        method: 'POST',
        body: JSON.stringify({ reason: input.reason }),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['feedRequests'] });
      queryClient.invalidateQueries({ queryKey: ['myActiveRequest'] });
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
      queryClient.invalidateQueries({ queryKey: ['providerRequestHistory'] });
    },
  });
}

/**
 * Cancels a request before it's matched to a job - cancellable up through
 * 'quoted'/'awaiting_provider', enforced server-side by cancel_request()
 * (0033_chat_richness_and_request_cancel.sql), which also clears standing
 * opportunities and notifies anyone already engaged (a quote already
 * sent, or the one provider a DIRECT request is waiting on). A pure data
 * write with no other business logic Nest needs to own, so - same as
 * dismiss_opportunity earlier this session - it goes straight to the RPC
 * regardless of isApiConfigured().
 */
export function useCancelRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { requestId: string; customerId: string }) => {
      const { error } = await supabase.rpc('cancel_request', {
        p_request_id: input.requestId,
        p_customer_id: input.customerId,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['myActiveRequest'] });
      queryClient.invalidateQueries({ queryKey: ['feedRequests'] });
    },
  });
}

/**
 * Edits a request's description/budget/location/photos - only while it's
 * still 'open' or 'matching' (not once a provider has quoted against the
 * original details), enforced server-side by update_request()
 * (0034_update_request.sql). Category is deliberately not editable here -
 * changing trade is a new request, not an edit of this one. New photo
 * URIs (local file URIs from the picker) are uploaded first and merged
 * with whichever existing uploaded URLs the caller kept.
 */
export function useUpdateRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      requestId: string;
      customerId: string;
      description: string;
      budget: number;
      locationLabel: string;
      existingPhotoUrls: string[];
      newPhotoUris: string[];
    }) => {
      const uploaded: string[] = [];
      for (const uri of input.newPhotoUris) {
        uploaded.push(await uploadRequestPhoto(input.customerId, uri));
      }
      const photos = [...input.existingPhotoUrls, ...uploaded];

      const { data, error } = await supabase.rpc('update_request', {
        p_request_id: input.requestId,
        p_customer_id: input.customerId,
        p_description: input.description,
        p_budget_min: input.budget,
        p_budget_max: input.budget,
        p_customer_budget: input.budget,
        p_location_label: input.locationLabel,
        p_photos: photos,
      });
      if (error) throw error;
      return data as ServiceRequest;
    },
    onSuccess: (request) => {
      queryClient.invalidateQueries({ queryKey: ['myActiveRequest'] });
      queryClient.setQueryData(['serviceRequest', request.id], request);
    },
  });
}

export function useNotifications(userId: string | null) {
  useRealtimeInvalidate({
    channel: `notifications:${userId ?? 'none'}`,
    table: 'notifications',
    filter: userId ? `user_id=eq.${userId}` : undefined,
    queryKeys: [['notifications', userId]],
    enabled: !!userId,
  });
  return useQuery({
    queryKey: ['notifications', userId],
    enabled: !!userId,
    // Realtime delivers new ones; this only covers a missed event.
    refetchInterval: 60_000,
    queryFn: async () => {
      if (isApiConfigured()) {
        const res = await apiFetch<{ data: import('../types/database').AppNotification[] }>(
          '/api/v1/requests/notifications',
        );
        return res.data ?? [];
      }
      const { data, error } = await supabase
        .from('notifications')
        .select('*')
        .eq('user_id', userId as string)
        .order('created_at', { ascending: false })
        .limit(40);
      if (error) throw error;
      return data ?? [];
    },
  });
}

/** Matches the existing Nest endpoint exactly: PATCH requests/notifications/:id/read
 * (see api/src/requests/requests.controller.ts). */
export function useMarkNotificationRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      if (isApiConfigured()) {
        return apiFetch(`/api/v1/requests/notifications/${id}/read`, { method: 'PATCH' });
      }
      const { error } = await supabase.from('notifications').update({ read_at: new Date().toISOString() }).eq('id', id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
  });
}

/** Marks every unread notification for this user read at once. */
export function useMarkAllNotificationsRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (userId: string) => {
      if (isApiConfigured()) {
        return apiFetch('/api/v1/requests/notifications/read-all', { method: 'POST' });
      }
      const { error } = await supabase
        .from('notifications')
        .update({ read_at: new Date().toISOString() })
        .eq('user_id', userId)
        .is('read_at', null);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
  });
}
