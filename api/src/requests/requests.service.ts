import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { SubscriptionsService } from '../payments/subscriptions.service';
import { SupabaseService } from '../supabase/supabase.service';
import type { CreateRequestDto } from './dto/requests.dto';

type Opportunity = {
  request_id: string;
  provider_id: string;
  score: number;
  distance_meters: number | null;
  status: string;
};

const OPEN_FOR_PROVIDERS = ['open', 'matching', 'quoted', 'awaiting_provider'];

@Injectable()
export class RequestsService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  async create(customerId: string, dto: CreateRequestDto) {
    const { data: category, error: catErr } = await this.supabase.client
      .from('categories')
      .select('id, budget_min, budget_max, default_label, active')
      .eq('id', dto.categoryId)
      .maybeSingle();
    if (catErr) {
      throw new BadRequestException({ code: 'CATEGORY_LOOKUP_FAILED', message: catErr.message });
    }
    if (!category) {
      throw new BadRequestException({ code: 'CATEGORY_NOT_FOUND', message: 'Unknown service category.' });
    }
    // Defense in depth: the picker (GET /categories) already excludes
    // archived categories, but a stale client cache could still submit one.
    if (!category.active) {
      throw new BadRequestException({ code: 'CATEGORY_ARCHIVED', message: 'This service category is no longer accepting new requests.' });
    }

    // This service writes with the server key, so check the organization here.
    if (dto.projectId && !dto.organizationId) {
      throw new BadRequestException({ code: 'ORG_REQUIRED', message: 'A project needs its organization.' });
    }
    if (dto.organizationId) {
      const { data: member } = await this.supabase.client
        .from('organization_members')
        .select('profile_id')
        .eq('organization_id', dto.organizationId)
        .eq('profile_id', customerId)
        .maybeSingle();
      if (!member) {
        throw new ForbiddenException({ code: 'NOT_ORG_MEMBER', message: 'Not a member of this organization.' });
      }
      if (dto.projectId) {
        const { data: project } = await this.supabase.client
          .from('projects')
          .select('id')
          .eq('id', dto.projectId)
          .eq('organization_id', dto.organizationId)
          .maybeSingle();
        if (!project) {
          throw new ForbiddenException({ code: 'PROJECT_NOT_FOUND', message: 'Project not found in this organization.' });
        }
      }
    }

    const bandMin = category.budget_min ?? 0;
    const stated =
      dto.budget ??
      (dto.budgetMin != null && dto.budgetMax != null && dto.budgetMin === dto.budgetMax
        ? dto.budgetMin
        : dto.budgetMin != null && dto.budgetMax != null
          ? Math.round((dto.budgetMin + dto.budgetMax) / 2)
          : dto.budgetMin ?? dto.budgetMax);

    if (stated == null || stated < 1) {
      throw new BadRequestException({
        code: 'BUDGET_REQUIRED',
        message: 'Enter a budget for this request.',
      });
    }
    // Only the minimum is a rule (providers rarely take work that pays less);
    // a bigger job than usual is allowed and providers quote what it needs.
    if (stated < bandMin || stated > 1_000_000) {
      throw new BadRequestException({
        code: 'BUDGET_OUT_OF_RANGE',
        message: `Budget must be at least GHS ${bandMin} for this service.`,
      });
    }

    const isDirect = Boolean(dto.preferredProviderId);

    if (isDirect) {
      if (dto.preferredProviderId === customerId) {
        throw new BadRequestException({
          code: 'INVALID_PROVIDER',
          message: 'You cannot send a direct request to yourself.',
        });
      }
      const { data: provider, error: pErr } = await this.supabase.client
        .from('profiles')
        .select('id, role, provider_category, availability_mode')
        .eq('id', dto.preferredProviderId!)
        .maybeSingle();
      if (pErr) {
        throw new BadRequestException({ code: 'PROVIDER_LOOKUP_FAILED', message: pErr.message });
      }
      const looksLikeProvider =
        !!provider && (provider.role === 'provider' || !!provider.provider_category);
      if (!looksLikeProvider) {
        throw new BadRequestException({
          code: 'PROVIDER_NOT_FOUND',
          message: 'Preferred provider was not found.',
        });
      }
      if (provider!.availability_mode === 'UNAVAILABLE' || provider!.availability_mode === 'PAUSED') {
        throw new BadRequestException({
          code: 'PROVIDER_UNAVAILABLE',
          message: 'That provider is not currently available.',
        });
      }
    }

    // A slot in the past is meaningless as an appointment; drop it.
    const preferredTime =
      dto.preferredTime && new Date(dto.preferredTime).getTime() > Date.now()
        ? new Date(dto.preferredTime).toISOString()
        : null;

    const locationLabel = dto.locationLabel.includes('Accra')
      ? dto.locationLabel
      : `${dto.locationLabel}, Accra`;

    // Saves the request and matches it in one transaction, so a failure
    // leaves nothing half-done.
    const { data, error } = await this.supabase.client.rpc('api_create_request', {
      p_request: {
        customer_id: customerId,
        category_id: dto.categoryId,
        category_label: dto.categoryLabel || category.default_label,
        description: dto.description,
        photos: dto.photos ?? [],
        budget_min: stated,
        budget_max: stated,
        customer_budget: stated,
        location_label: locationLabel,
        match_radius_meters: dto.matchRadiusMeters ?? 10000,
        preferred_provider_id: dto.preferredProviderId ?? null,
        preferred_time: preferredTime,
        request_mode: isDirect ? 'DIRECT' : 'GENERAL',
        status: isDirect ? 'awaiting_provider' : 'matching',
        organization_id: dto.organizationId ?? null,
        project_id: dto.projectId ?? null,
      },
    });

    if (error) {
      throw new BadRequestException({ code: 'REQUEST_CREATE_FAILED', message: error.message });
    }

    const { request, opportunities } = data as {
      request: { id: string } & Record<string, unknown>;
      opportunities: Opportunity[];
    };
    return { request, opportunities, matchedCount: opportunities.length };
  }

  /** Matches again. Direct requests only ever notify the chosen provider. */
  async runMatching(requestId: string, limit = 20) {
    const { data, error } = await this.supabase.client.rpc('api_run_matching', {
      p_request_id: requestId,
      p_limit: limit,
    });
    if (error) {
      if (error.message?.includes('DIRECT_MISSING_PROVIDER')) {
        throw new BadRequestException({
          code: 'DIRECT_MISSING_PROVIDER',
          message: 'Direct request has no preferred provider.',
        });
      }
      throw new BadRequestException({ code: 'MATCH_FAILED', message: error.message });
    }
    return (data ?? []) as Opportunity[];
  }

  async acceptDirect(requestId: string, providerId: string) {
    await this.subscriptions.assertCanTakeWork(providerId);
    const { data, error } = await this.supabase.client.rpc('accept_direct_request', {
      p_request_id: requestId,
      p_provider_id: providerId,
    });
    if (error) {
      const msg = error.message ?? 'Accept failed';
      if (msg.includes('NOT_DIRECT_PROVIDER')) {
        throw new ForbiddenException({ code: 'NOT_DIRECT_PROVIDER', message: 'Not your direct request.' });
      }
      if (msg.includes('REQUEST_NOT_AWAITING')) {
        throw new BadRequestException({
          code: 'REQUEST_NOT_AWAITING',
          message: 'This request is no longer awaiting a response.',
        });
      }
      throw new BadRequestException({ code: 'ACCEPT_DIRECT_FAILED', message: msg });
    }
    return data;
  }

  async rejectDirect(requestId: string, providerId: string, reason: string) {
    const { data, error } = await this.supabase.client.rpc('reject_direct_request', {
      p_request_id: requestId,
      p_provider_id: providerId,
      p_reason: reason,
    });
    if (error) {
      const msg = error.message ?? 'Reject failed';
      if (msg.includes('NOT_DIRECT_PROVIDER')) {
        throw new ForbiddenException({ code: 'NOT_DIRECT_PROVIDER', message: 'Not your direct request.' });
      }
      if (msg.includes('REASON_REQUIRED')) {
        throw new BadRequestException({
          code: 'REASON_REQUIRED',
          message: 'Please provide a short reason for declining.',
        });
      }
      if (msg.includes('REQUEST_NOT_AWAITING')) {
        throw new BadRequestException({
          code: 'REQUEST_NOT_AWAITING',
          message: 'This request is no longer awaiting a response.',
        });
      }
      throw new BadRequestException({ code: 'REJECT_DIRECT_FAILED', message: msg });
    }
    return data;
  }

  async listNotifications(userId: string) {
    const { data, error } = await this.supabase.client
      .from('notifications')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(40);
    if (error) {
      throw new BadRequestException({ code: 'NOTIFICATIONS_FAILED', message: error.message });
    }
    return data ?? [];
  }

  async countUnreadNotifications(userId: string) {
    const { count, error } = await this.supabase.client
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .is('read_at', null);
    if (error) {
      throw new BadRequestException({ code: 'NOTIFICATIONS_FAILED', message: error.message });
    }
    return count ?? 0;
  }

  async markAllNotificationsRead(userId: string) {
    const { error } = await this.supabase.client
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('user_id', userId)
      .is('read_at', null);
    if (error) {
      throw new BadRequestException({ code: 'NOTIFICATION_UPDATE_FAILED', message: error.message });
    }
    return { ok: true };
  }

  async markNotificationRead(userId: string, notificationId: string) {
    const { error } = await this.supabase.client
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('id', notificationId)
      .eq('user_id', userId);
    if (error) {
      throw new BadRequestException({ code: 'NOTIFICATION_UPDATE_FAILED', message: error.message });
    }
    return { ok: true };
  }

  async getRequest(requestId: string, userId: string) {
    const { data, error } = await this.supabase.client
      .from('service_requests')
      .select('*')
      .eq('id', requestId)
      .maybeSingle();
    if (error) throw new BadRequestException({ code: 'REQUEST_LOOKUP_FAILED', message: error.message });
    if (!data) throw new NotFoundException({ code: 'REQUEST_NOT_FOUND', message: 'Request not found.' });

    const isOwner = data.customer_id === userId;
    if (!isOwner) {
      const { data: opp } = await this.supabase.client
        .from('request_opportunities')
        .select('id')
        .eq('request_id', requestId)
        .eq('provider_id', userId)
        .maybeSingle();
      if (!opp && data.preferred_provider_id !== userId) {
        throw new ForbiddenException({
          code: 'REQUEST_FORBIDDEN',
          message: 'Not allowed to view this request.',
        });
      }
    }
    return data;
  }

  async listMine(customerId: string) {
    const { data, error } = await this.supabase.client
      .from('service_requests')
      .select('*')
      .eq('customer_id', customerId)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) throw new BadRequestException({ code: 'REQUEST_LIST_FAILED', message: error.message });
    return data ?? [];
  }

  async listOpportunities(requestId: string, customerId: string) {
    const request = await this.getRequest(requestId, customerId);
    if (request.customer_id !== customerId) {
      throw new ForbiddenException({
        code: 'REQUEST_FORBIDDEN',
        message: 'Only the customer can list matches.',
      });
    }
    const { data, error } = await this.supabase.client
      .from('request_opportunities')
      .select(
        '*, profiles:provider_id(id, full_name, initials, area, photo_url, provider_category, provider_rating, provider_verified, provider_certified, verification_level)',
      )
      .eq('request_id', requestId)
      .order('score', { ascending: false });
    if (error) throw new BadRequestException({ code: 'OPP_LIST_FAILED', message: error.message });
    return data ?? [];
  }

  async providerFeed(providerId: string) {
    // Opportunities are synced when a provider's categories/areas/availability
    // actually change (see setProviderCategories, replaceServiceAreas,
    // setAvailabilityMode) rather than on every feed read - re-running the
    // full match_providers_for_request scan here on each load/pull-to-refresh
    // multiplied cost for no benefit, since nothing relevant changes between
    // reads.
    const { data, error } = await this.supabase.client
      .from('request_opportunities')
      .select(
        'id, score, distance_meters, status, created_at, request:request_id!inner(id, category_label, description, photos, budget_min, budget_max, customer_budget, location_label, status, created_at, customer_id, request_mode, preferred_provider_id, rejection_reason)',
      )
      .eq('provider_id', providerId)
      .in('status', ['NOTIFIED', 'VIEWED', 'QUOTED'])
      // Filtered here, so closed requests don't use up the 40 places.
      .in('request.status', OPEN_FOR_PROVIDERS)
      .order('created_at', { ascending: false })
      .limit(40);
    if (error) throw new BadRequestException({ code: 'FEED_FAILED', message: error.message });

    type FeedRow = {
      id: string;
      score: number;
      distance_meters: number | null;
      status: string;
      created_at: string;
      request: {
        id: string;
        category_label: string;
        description: string;
        photos: string[];
        budget_min: number | null;
        budget_max: number | null;
        customer_budget?: number | null;
        location_label: string;
        status: string;
        created_at: string;
        customer_id: string;
        request_mode?: string;
        preferred_provider_id?: string | null;
      } | null;
    };

    const rows = (data ?? []) as unknown as FeedRow[];
    const requestIds = rows.map((r) => r.request?.id).filter(Boolean) as string[];

    let myQuotes: Array<{ request_id: string; id: string; price: number }> = [];
    if (requestIds.length) {
      const { data: quotes } = await this.supabase.client
        .from('quotes')
        .select('id, request_id, price')
        .eq('provider_id', providerId)
        .in('request_id', requestIds);
      myQuotes = quotes ?? [];
    }
    const quoteByRequest = new Map(myQuotes.map((q) => [q.request_id, q]));

    return rows.map((r) => ({
      ...r,
      myQuote: r.request?.id ? quoteByRequest.get(r.request.id) ?? null : null,
    }));
  }
}
