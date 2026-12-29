-- Database query fixes: indexes, locking, atomic writes and less work per read.
-- Run after 0094. Safe to run more than once. Changes no existing data apart
-- from filling the new map point columns on profiles.

begin;

-- 1. Indexes ----------------------------------------------------------------

create index if not exists jobs_request_idx on public.jobs (request_id);
create index if not exists jobs_quote_idx on public.jobs (quote_id);
create index if not exists jobs_customer_started_idx on public.jobs (customer_id, started_at desc);
create index if not exists jobs_provider_started_idx on public.jobs (provider_id, started_at desc);
create index if not exists chat_threads_job_idx on public.chat_threads (job_id) where job_id is not null;
create index if not exists reviews_provider_idx on public.reviews (provider_id, created_at desc);
create index if not exists reviews_customer_idx on public.reviews (customer_id);
create index if not exists customer_reviews_provider_idx on public.customer_reviews (provider_id);
create index if not exists service_requests_status_created_idx on public.service_requests (status, created_at desc);
create index if not exists service_requests_customer_created_idx on public.service_requests (customer_id, created_at desc);
create index if not exists profiles_provider_rating_idx on public.profiles (provider_rating desc) where role = 'provider';
create index if not exists chat_messages_unread_idx on public.chat_messages (thread_id, sender_id) where read_at is null;
create index if not exists notifications_unread_idx on public.notifications (user_id) where read_at is null;
create index if not exists user_blocks_blocked_idx on public.user_blocks (blocked_id);
create index if not exists user_reports_reporter_idx on public.user_reports (reporter_id, created_at);
create index if not exists push_outbox_sending_idx on public.push_outbox (id) where status = 'sending';
create index if not exists push_outbox_receipt_idx on public.push_outbox (receipt_request_id)
  where receipt_request_id is not null and receipt_checked_at is null;
create index if not exists push_outbox_sent_idx on public.push_outbox (sent_at)
  where status = 'sent' and receipt_checked_at is null;

-- 2. Quote stats in one call ------------------------------------------------

create or replace function public.my_quote_stats()
returns table (total integer, acceptance_rate integer, avg_response_mins integer)
language sql stable security invoker set search_path = public as $$
  select count(*)::int,
         round(100.0 * count(*) filter (where q.status = 'accepted') / nullif(count(*), 0))::int,
         round(avg(extract(epoch from q.created_at - r.created_at) / 60)
               filter (where q.created_at >= r.created_at))::int
  from public.quotes q
  left join public.service_requests r on r.id = q.request_id
  where q.provider_id = auth.uid();
$$;
revoke all on function public.my_quote_stats() from public, anon;
grant execute on function public.my_quote_stats() to authenticated;

-- 3. Matching considers active providers -----------------------------------

create or replace function public.match_providers_for_request(
  p_request_id uuid,
  p_limit integer default 20
)
returns table (
  provider_id uuid,
  score numeric,
  distance_meters double precision
)
language sql
stable
set search_path = public, extensions
as $$
  with req as (
    select
      r.id,
      r.customer_id,
      r.category_id,
      r.category_label,
      r.match_radius_meters,
      coalesce(
        r.location,
        (
          select a.location from public.area_centroids a
          where r.location_label ilike '%' || a.name || '%'
          order by length(a.name) desc
          limit 1
        )
      ) as geom,
      lower(trim(split_part(r.category_label, '·', 1))) as trade
    from public.service_requests r
    where r.id = p_request_id
  ),
  candidates as (
    select
      p.id as pid,
      req.trade,
      req.category_id,
      req.geom,
      req.match_radius_meters,
      coalesce(p.provider_rating, 0) as rating,
      p.provider_certified,
      p.provider_verified,
      p.availability_mode,
      p.provider_category,
      exists (
        select 1
        from public.provider_categories pc
        where pc.provider_id = p.id
          and (
            (req.category_id is not null and pc.category_id = req.category_id)
            or exists (
              select 1 from public.categories c
              where c.id = pc.category_id
                and lower(c.name) like '%' || req.trade || '%'
            )
          )
      ) as category_hit,
      (
        select min(hit.d) from (
          select ST_Distance(req.geom, sa.center) as d
          from public.provider_service_areas sa
          where sa.provider_id = p.id
            and sa.type = 'RADIUS'
            and sa.center is not null
            and req.geom is not null
            and ST_DWithin(req.geom, sa.center, sa.radius_meters)
          union all
          select ST_Distance(req.geom, ac.location) as d
          from public.provider_service_areas sa
          join public.area_centroids ac on ac.name = sa.city_name
          where sa.provider_id = p.id
            and sa.type = 'CITY'
            and req.geom is not null
            and ST_DWithin(req.geom, ac.location, req.match_radius_meters)
          union all
          select ST_Distance(req.geom, p.location) as d
          from (select 1) as _
          where p.location is not null
            and req.geom is not null
            and not exists (
              select 1 from public.provider_service_areas sa2 where sa2.provider_id = p.id
            )
            and ST_DWithin(req.geom, p.location, req.match_radius_meters)
        ) hit
      ) as dist_m
    from public.profiles p
    cross join req
    where p.role = 'provider'
      and p.suspended_at is null
      and p.id <> req.customer_id
      and p.availability_mode not in ('UNAVAILABLE', 'PAUSED')
      and (
        req.trade = ''
        or lower(coalesce(p.provider_category, '')) like '%' || req.trade || '%'
        or exists (
          select 1
          from public.provider_categories pc
          where pc.provider_id = p.id
            and (
              (req.category_id is not null and pc.category_id = req.category_id)
              or exists (
                select 1 from public.categories c
                where c.id = pc.category_id
                  and lower(c.name) like '%' || req.trade || '%'
              )
            )
        )
        or exists (
          select 1
          from public.provider_skills ps
          join public.skills s on s.id = ps.skill_id
          join public.categories c on c.id = s.category_id
          where ps.provider_id = p.id
            and (
              lower(c.name) like '%' || req.trade || '%'
              or (req.category_id is not null and s.category_id = req.category_id)
            )
        )
      )
  )
  select
    c.pid as provider_id,
    (
      case
        when c.category_hit then 40
        when lower(coalesce(c.provider_category, '')) like '%' || c.trade || '%' then 40
        else 10
      end
      + c.rating * 8
      + case when c.provider_certified then 10 when c.provider_verified then 5 else 0 end
      + case when c.availability_mode = 'AVAILABLE_NOW' then 15 else 0 end
      + greatest(0, 20 - coalesce(c.dist_m, 15000) / 1000.0)
    )::numeric as score,
    c.dist_m as distance_meters
  from candidates c
  where c.dist_m is not null
     or c.geom is null
  order by score desc, distance_meters asc nulls last
  limit greatest(1, least(coalesce(p_limit, 20), 50));
$$;

-- 4. Provider search starts from coverage ----------------------------------

create or replace function public.search_providers_geo(
  p_lng double precision,
  p_lat double precision,
  p_radius_meters integer default 10000,
  p_category text default null,
  p_min_verification text default null
)
returns table (
  id uuid,
  full_name text,
  initials text,
  area text,
  photo_url text,
  tagline text,
  provider_category text,
  provider_rating numeric,
  provider_jobs_count integer,
  provider_verified boolean,
  provider_certified boolean,
  verification_level text,
  availability_mode text,
  distance_meters double precision
)
language sql
stable
security definer
set search_path = public, extensions
as $$
  with origin as (
    select ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography as geom
  ),
  -- Start from the coverage that reaches the point, not from every provider.
  hits as (
    select sa.provider_id as pid, ST_Distance(o.geom, sa.center) as d
    from origin o
    join public.provider_service_areas sa
      on sa.type = 'RADIUS' and sa.center is not null
     and ST_DWithin(o.geom, sa.center, coalesce(sa.radius_meters, p_radius_meters))
    union all
    select sa.provider_id, ST_Distance(o.geom, ac.location)
    from origin o
    join public.area_centroids ac on ST_DWithin(o.geom, ac.location, p_radius_meters)
    join public.provider_service_areas sa on sa.city_name = ac.name and sa.type = 'CITY'
    union all
    select p.id, ST_Distance(o.geom, p.location)
    from origin o
    join public.profiles p on p.location is not null and ST_DWithin(o.geom, p.location, p_radius_meters)
    where not exists (select 1 from public.provider_service_areas sa2 where sa2.provider_id = p.id)
  ),
  nearest as (
    select pid, min(d) as distance_meters from hits group by pid
  ),
  ranked as (
    select
      p.id,
      p.full_name,
      p.initials,
      p.area,
      p.photo_url,
      p.tagline,
      p.provider_category,
      p.provider_rating,
      p.provider_jobs_count,
      p.provider_verified,
      p.provider_certified,
      p.verification_level::text,
      p.availability_mode::text,
      n.distance_meters
    from nearest n
    join public.profiles p on p.id = n.pid
    where p.role = 'provider'
      and p.suspended_at is null
      and p.availability_mode <> 'UNAVAILABLE'
      and p.availability_mode <> 'PAUSED'
      and (
        p_category is null
        or p.provider_category ilike '%' || p_category || '%'
        or exists (
          select 1
          from public.provider_categories pc
          join public.categories c on c.id = pc.category_id
          where pc.provider_id = p.id
            and (
              c.name ilike p_category
              or c.id = lower(replace(p_category, ' ', '_'))
              or c.name ilike '%' || p_category || '%'
            )
        )
      )
      and (
        p_min_verification is null
        or p.verification_level::text = p_min_verification
        or (p_min_verification = 'IDENTITY_VERIFIED' and p.verification_level::text in (
          'IDENTITY_VERIFIED', 'PROFESSION_VERIFIED', 'EXPERIENCE_VERIFIED', 'SOLID_CONNECT_VERIFIED'
        ))
        or p.provider_verified = true
      )
  )
  select
    id, full_name, initials, area, photo_url, tagline, provider_category,
    provider_rating, provider_jobs_count, provider_verified, provider_certified,
    verification_level, availability_mode, distance_meters
  from ranked
  order by distance_meters asc, provider_rating desc
  limit 50;
$$;
create index if not exists profiles_location_gix on public.profiles using gist (location);

-- 5. The map reads a stored point for each profile --------------------------

-- Where each profile sits on the map when it is not live. Kept by triggers so
-- the map does not work it out for every provider on every refresh.
alter table public.profiles
  add column if not exists map_lat double precision,
  add column if not exists map_lng double precision,
  add column if not exists map_area_label text;

create or replace function public.set_profile_map_point()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  ac record;
  sa record;
begin
  select a.name, a.location into ac
  from public.area_centroids a
  where new.area ilike '%' || a.name || '%'
  order by length(a.name) desc
  limit 1;

  select coalesce(city.location, s.center) as loc, s.city_name into sa
  from public.provider_service_areas s
  left join public.area_centroids city on city.name = s.city_name
  where s.provider_id = new.id
  order by s.created_at
  limit 1;

  if ac.location is not null then
    new.map_lat := ST_Y(ac.location::geometry);
    new.map_lng := ST_X(ac.location::geometry);
  else
    new.map_lat := public.presence_grid(ST_Y(coalesce(sa.loc, new.location)::geometry));
    new.map_lng := public.presence_grid(ST_X(coalesce(sa.loc, new.location)::geometry));
  end if;
  new.map_area_label := coalesce(ac.name, sa.city_name, split_part(new.area, ',', 1));
  return new;
end;
$$;

drop trigger if exists profiles_set_map_point on public.profiles;
create trigger profiles_set_map_point
  before insert or update of area, location, map_lat, map_lng, map_area_label on public.profiles
  for each row execute function public.set_profile_map_point();

create or replace function public.refresh_map_point_from_service_area()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.profiles set map_lat = null
  where id in (case when tg_op <> 'INSERT' then old.provider_id end,
               case when tg_op <> 'DELETE' then new.provider_id end);
  return null;
end;
$$;

drop trigger if exists service_areas_refresh_map_point on public.provider_service_areas;
create trigger service_areas_refresh_map_point
  after insert or update or delete on public.provider_service_areas
  for each row execute function public.refresh_map_point_from_service_area();

create or replace function public.refresh_all_map_points()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.profiles set map_lat = null where true;
  return null;
end;
$$;

drop trigger if exists area_centroids_refresh_map_points on public.area_centroids;
create trigger area_centroids_refresh_map_points
  after insert or update or delete on public.area_centroids
  for each statement execute function public.refresh_all_map_points();

update public.profiles set map_lat = null where true;

create index if not exists profiles_map_point_idx
  on public.profiles (map_lat, map_lng) where role = 'provider';

create or replace function public.map_providers(
  p_min_lat double precision,
  p_min_lng double precision,
  p_max_lat double precision,
  p_max_lng double precision,
  p_category text default null
)
returns table (
  id uuid,
  full_name text,
  initials text,
  photo_url text,
  provider_category text,
  provider_rating numeric,
  provider_jobs_count integer,
  provider_verified boolean,
  verification_level text,
  lat double precision,
  lng double precision,
  updated_at timestamptz,
  is_live boolean,
  area_label text,
  availability_mode text
)
language sql
stable
security definer
set search_path = public, extensions
as $$
  with candidates as (
    select p.*
    from public.profiles p
    where auth.uid() is not null
      and p.role = 'provider'
      and p.suspended_at is null
      and p.id <> auth.uid()
      and (
        (p.map_lat between least(p_min_lat, p_max_lat) and greatest(p_min_lat, p_max_lat)
         and p.map_lng between least(p_min_lng, p_max_lng) and greatest(p_min_lng, p_max_lng))
        or p.id in (
          select pp.provider_id from public.provider_presence pp
          where pp.updated_at > now() - interval '10 minutes'
        )
      )
      and not public.is_blocked_between(auth.uid(), p.id)
      and (
        p_category is null
        or trim(p_category) = ''
        or lower(coalesce(p.provider_category, '')) like '%' || lower(trim(p_category)) || '%'
        or exists (
          select 1
          from public.provider_categories pc
          join public.categories c on c.id = pc.category_id
          where pc.provider_id = p.id
            and lower(c.name) = lower(trim(p_category))
        )
      )
  ),
  placed as (
    select
      c.id,
      c.full_name,
      c.initials,
      c.photo_url,
      c.provider_category,
      coalesce(c.provider_rating, 0)::numeric as provider_rating,
      coalesce(c.provider_jobs_count, 0)::integer as provider_jobs_count,
      coalesce(c.provider_verified, false) as provider_verified,
      c.verification_level::text as verification_level,
      (live.provider_id is not null) as is_live,
      live.updated_at,
      case when live.provider_id is not null then live.lat else c.map_lat end as lat,
      case when live.provider_id is not null then live.lng else c.map_lng end as lng,
      c.map_area_label as area_label,
      c.availability_mode::text as availability_mode
    from candidates c
    left join public.provider_presence live
      on live.provider_id = c.id
     and c.availability_mode = 'AVAILABLE_NOW'
     and live.updated_at > now() - interval '10 minutes'
  )
  select
    id, full_name, initials, photo_url, provider_category, provider_rating,
    provider_jobs_count, provider_verified, verification_level,
    lat, lng, updated_at, is_live, area_label, availability_mode
  from placed
  where lat is not null
    and lng is not null
    and lat between least(p_min_lat, p_max_lat) and greatest(p_min_lat, p_max_lat)
    and lng between least(p_min_lng, p_max_lng) and greatest(p_min_lng, p_max_lng)
  order by is_live desc, provider_rating desc
  limit 200;
$$;

-- 6. Row-level security looks visibility up once per query ------------------

create or replace function public.my_visible_request_ids()
returns setof uuid
language sql stable security definer set search_path = public as $$
  select r.id from public.service_requests r
    join public.organization_members m on m.organization_id = r.organization_id
    where m.profile_id = auth.uid()
  union select request_id from public.request_opportunities where provider_id = auth.uid()
  union select request_id from public.quotes where provider_id = auth.uid()
  union select request_id from public.jobs where provider_id = auth.uid() or customer_id = auth.uid()
$$;
revoke all on function public.my_visible_request_ids() from public, anon;
grant execute on function public.my_visible_request_ids() to authenticated;

alter policy "request parties read requests" on public.service_requests
  using (
    customer_id = (select auth.uid())
    or preferred_provider_id = (select auth.uid())
    or (select public.is_admin())
    or id in (select public.my_visible_request_ids())
  );

alter policy "job parties read jobs" on public.jobs
  using (
    customer_id = (select auth.uid())
    or provider_id = (select auth.uid())
    or (select public.is_admin())
    or public.is_request_owner(request_id)
  );

alter policy "quote parties read quotes" on public.quotes
  using (
    provider_id = (select auth.uid())
    or (select public.is_admin())
    or public.is_request_owner(request_id)
  );

-- 7. Less work when a provider syncs opportunities --------------------------

create or replace function public.sync_provider_opportunities(p_provider_id uuid)
returns integer
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  r record;
  m record;
  n integer := 0;
begin
  if p_provider_id is null then
    return 0;
  end if;

  if auth.role() <> 'service_role' and auth.uid() is distinct from p_provider_id then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  -- Matching never returns a provider who is not eligible, so stop early.
  if not exists (
    select 1 from public.profiles
    where id = p_provider_id and role = 'provider' and suspended_at is null
      and availability_mode not in ('UNAVAILABLE', 'PAUSED')
  ) then
    return 0;
  end if;

  for r in
    select sr.id
    from public.service_requests sr
    where sr.status in ('open', 'matching', 'quoted')
      and coalesce(sr.request_mode, 'GENERAL') <> 'DIRECT'
      and sr.preferred_provider_id is null
      and sr.customer_id <> p_provider_id
      and not exists (
        select 1 from public.request_opportunities o
        where o.request_id = sr.id
          and o.provider_id = p_provider_id
          and o.status = 'DISMISSED'
      )
      and exists (
        select 1
        from public.provider_categories pc
        left join public.categories c on c.id = pc.category_id
        where pc.provider_id = p_provider_id
          and (
            pc.category_id = sr.category_id
            or (
              c.name is not null
              and lower(coalesce(sr.category_label, '')) like '%' || lower(c.name) || '%'
            )
          )
      )
  loop
    select mp.provider_id, mp.score, mp.distance_meters
      into m
    from public.match_providers_for_request(r.id, 50) mp
    where mp.provider_id = p_provider_id
    limit 1;

    if found then
      insert into public.request_opportunities (
        request_id, provider_id, score, distance_meters, status
      )
      values (
        r.id, m.provider_id, m.score, m.distance_meters, 'NOTIFIED'
      )
      on conflict (request_id, provider_id) do update
        set score = excluded.score,
            distance_meters = excluded.distance_meters
      where request_opportunities.status <> 'DISMISSED';
      n := n + 1;
    end if;
  end loop;

  return n;
end;
$$;

-- 8. Slot check runs one at a time per provider ----------------------------

create or replace function public.prevent_provider_double_booking()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.scheduled_for is null or new.status not in ('accepted', 'in_progress') then
    return new;
  end if;

  -- One booking check per provider at a time.
  perform pg_advisory_xact_lock(hashtextextended('booking:' || new.provider_id::text, 0));

  if exists (
    select 1 from public.jobs o
    where o.provider_id = new.provider_id
      and o.id <> new.id
      and o.status in ('accepted', 'in_progress')
      and o.scheduled_for is not null
      and abs(extract(epoch from (o.scheduled_for - new.scheduled_for))) < 2 * 3600
  ) then
    if tg_op = 'INSERT' then
      -- A job created from an accepted quote must still be created. Drop the
      -- clashing time instead; both sides can agree a new one ("Set a time").
      new.scheduled_for := null;
    else
      raise exception 'SLOT_TAKEN' using errcode = '23P01';
    end if;
  end if;

  return new;
end;
$$;

-- 9. One lock order for accepting and declining quotes ----------------------

create or replace function public.accept_quote(
  p_quote_id uuid,
  p_customer_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  q public.quotes%rowtype;
  r public.service_requests%rowtype;
  j public.jobs%rowtype;
  title text;
begin
  if auth.role() <> 'service_role' and auth.uid() is distinct from p_customer_id then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  -- Lock the request first, then the quote, everywhere, to avoid deadlocks.
  perform 1 from public.service_requests
  where id = (select request_id from public.quotes where id = p_quote_id)
  for update;

  select * into q from public.quotes where id = p_quote_id for update;
  if not found then raise exception 'QUOTE_NOT_FOUND'; end if;
  if q.status <> 'sent' then raise exception 'QUOTE_NOT_OPEN'; end if;
  if q.provider_id = p_customer_id then raise exception 'CANNOT_ACCEPT_OWN_QUOTE'; end if;

  select * into r from public.service_requests where id = q.request_id for update;
  if not found then raise exception 'REQUEST_NOT_FOUND'; end if;
  if r.customer_id <> p_customer_id then raise exception 'NOT_REQUEST_OWNER'; end if;
  if r.status not in ('matching', 'quoted', 'open', 'awaiting_provider') then
    raise exception 'REQUEST_NOT_ACCEPTABLE';
  end if;

  if exists (select 1 from public.jobs j2 where j2.quote_id = q.id) then
    select * into j from public.jobs where quote_id = q.id limit 1;
    return jsonb_build_object('job', to_jsonb(j), 'quote', to_jsonb(q));
  end if;

  update public.quotes set status = 'accepted', updated_at = now() where id = q.id;
  update public.quotes
    set status = 'declined', updated_at = now()
    where request_id = r.id and id <> q.id and status = 'sent';
  update public.service_requests set status = 'accepted' where id = r.id;

  update public.request_opportunities
    set status = 'QUOTED'
    where request_id = r.id and provider_id = q.provider_id;

  title := trim(split_part(r.category_label, '·', 2));
  if title = '' then title := r.category_label; end if;

  insert into public.jobs (
    request_id, quote_id, customer_id, provider_id, title, price, location_label, step, status
  ) values (
    r.id, q.id, r.customer_id, q.provider_id, title, q.price, r.location_label, 1, 'accepted'
  )
  returning * into j;

  insert into public.chat_threads (request_id, provider_id, customer_id, job_id)
  values (r.id, q.provider_id, r.customer_id, j.id)
  on conflict (request_id, provider_id) do update
    set job_id = excluded.job_id;

  insert into public.job_events (job_id, actor_id, event_type, from_step, to_step, note)
  values (j.id, p_customer_id, 'CREATED', 0, 1, 'Job created - waiting for provider to start');

  select * into q from public.quotes where id = p_quote_id;
  return jsonb_build_object('job', to_jsonb(j), 'quote', to_jsonb(q));
end;
$$;

create or replace function public.accept_quote_checked(
  p_quote_id uuid,
  p_expected_price integer,
  p_expected_revision integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  selected_quote public.quotes%rowtype;
  existing_job public.jobs%rowtype;
begin
  perform 1 from public.service_requests request
  where request.id = (select request_id from public.quotes where id = p_quote_id)
    and request.customer_id = auth.uid()
  for update;

  select quote.* into selected_quote
  from public.quotes quote
  join public.service_requests request on request.id = quote.request_id
  where quote.id = p_quote_id and request.customer_id = auth.uid()
  for update of quote;

  if not found then raise exception 'QUOTE_NOT_FOUND'; end if;
  if selected_quote.price is distinct from p_expected_price
     or coalesce(selected_quote.revision, 1) is distinct from p_expected_revision then
    raise exception 'QUOTE_CHANGED';
  end if;
  if selected_quote.status = 'accepted' then
    select * into existing_job from public.jobs
    where quote_id = selected_quote.id and customer_id = auth.uid();
    if found then
      return jsonb_build_object('job', to_jsonb(existing_job), 'quote', to_jsonb(selected_quote));
    end if;
  end if;

  return public.accept_quote(p_quote_id, auth.uid());
end;
$$;

create or replace function public.decline_quote(
  p_quote_id uuid,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  q public.quotes%rowtype;
  r public.service_requests%rowtype;
begin
  perform 1 from public.service_requests
  where id = (select request_id from public.quotes where id = p_quote_id)
  for update;

  select * into q from public.quotes where id = p_quote_id for update;
  if not found then raise exception 'QUOTE_NOT_FOUND'; end if;
  select * into r from public.service_requests where id = q.request_id for update;
  if auth.uid() is distinct from r.customer_id then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  if q.status <> 'sent' then raise exception 'QUOTE_NOT_OPEN'; end if;

  update public.quotes
  set status = 'declined',
      decline_reason = nullif(left(btrim(coalesce(p_reason, '')), 300), ''),
      counter_price = null,
      counter_note = null,
      counter_at = null,
      updated_at = now()
  where id = q.id
  returning * into q;

  -- Declined the last open quote: the request goes back to collecting
  -- quotes instead of sitting in "quoted" with nothing to show.
  if r.status = 'quoted'
     and not exists (select 1 from public.quotes where request_id = r.id and status = 'sent') then
    update public.service_requests set status = 'matching' where id = r.id;
  end if;

  insert into public.notifications (user_id, type, title, body, data)
  values (q.provider_id, 'QUOTE_DECLINED', 'A customer declined your quote',
          coalesce(q.decline_reason, 'They chose not to go ahead with this quote.'),
          jsonb_build_object('requestId', q.request_id, 'quoteId', q.id));

  return to_jsonb(q);
end;
$$;

-- 10. Daily limits count one insert at a time ------------------------------

create or replace function public.limit_job_posts()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('job_posts:' || coalesce(new.customer_id::text, ''), 0));
  if (select count(*) from public.job_posts
      where customer_id = new.customer_id and created_at > now() - interval '1 day') >= 5 then
    raise exception 'JOB_POST_RATE_LIMIT';
  end if;
  return new;
end;
$$;

create or replace function public.limit_user_reports()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('user_reports:' || coalesce(new.reporter_id::text, ''), 0));
  if (select count(*) from public.user_reports
      where reporter_id = new.reporter_id and created_at > now() - interval '1 day') >= 20 then
    raise exception 'REPORT_RATE_LIMIT';
  end if;
  return new;
end;
$$;

create or replace function public.limit_dispute_evidence()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('dispute_evidence:' || coalesce(new.dispute_id::text, ''), 0));
  if (select count(*) from public.dispute_evidence
      where dispute_id = new.dispute_id and author_id = new.author_id) >= 5 then
    raise exception 'EVIDENCE_LIMIT' using errcode = '54000';
  end if;
  return new;
end;
$$;

create or replace function public.opened_chat_threads_today()
returns integer
language sql
volatile
security definer
set search_path = public
as $$
  select count(*)::int from public.chat_threads
  where customer_id = auth.uid() and created_at > now() - interval '1 day';
$$;

-- Runs before the policy that counts today's chats, so the count is exact.
create or replace function public.lock_new_chat_thread()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('chat_threads:' || new.customer_id::text, 0));
  return new;
end;
$$;

drop trigger if exists chat_threads_lock_new on public.chat_threads;
create trigger chat_threads_lock_new
  before insert on public.chat_threads
  for each row execute function public.lock_new_chat_thread();

-- 11. Matching and other multi-step writes in one transaction (API) ---------

create or replace function public.api_run_matching(p_request_id uuid, p_limit integer default 20)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  r public.service_requests%rowtype;
  v_rows jsonb;
begin
  select * into r from public.service_requests where id = p_request_id for update;
  if not found then raise exception 'REQUEST_NOT_FOUND'; end if;

  if r.preferred_provider_id is not null or r.request_mode = 'DIRECT' then
    if r.preferred_provider_id is null then raise exception 'DIRECT_MISSING_PROVIDER'; end if;
    delete from public.request_opportunities where request_id = r.id;
    insert into public.request_opportunities (request_id, provider_id, score, distance_meters, status)
    values (r.id, r.preferred_provider_id, 100, null, 'NOTIFIED');
    update public.service_requests set matched_at = now(), status = 'awaiting_provider' where id = r.id;
    return jsonb_build_array(jsonb_build_object(
      'request_id', r.id, 'provider_id', r.preferred_provider_id,
      'score', 100, 'distance_meters', null, 'status', 'NOTIFIED'));
  end if;

  -- Keep rows a provider has dismissed or quoted on.
  delete from public.request_opportunities
  where request_id = r.id and status in ('NOTIFIED', 'VIEWED');

  with matches as (
    select * from public.match_providers_for_request(r.id, p_limit)
  ), saved as (
    insert into public.request_opportunities (request_id, provider_id, score, distance_meters, status)
    select r.id, m.provider_id, m.score, m.distance_meters, 'NOTIFIED' from matches m
    on conflict (request_id, provider_id) do nothing
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'request_id', r.id, 'provider_id', m.provider_id,
           'score', m.score, 'distance_meters', m.distance_meters, 'status', 'NOTIFIED')
         order by m.score desc, m.distance_meters asc nulls last), '[]'::jsonb)
  into v_rows
  from matches m;

  update public.service_requests set matched_at = now(), status = 'matching' where id = r.id;
  return v_rows;
end;
$$;

create or replace function public.api_create_request(p_request jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v public.service_requests%rowtype := jsonb_populate_record(null::public.service_requests, p_request);
  r public.service_requests%rowtype;
  v_opportunities jsonb;
begin
  insert into public.service_requests (
    customer_id, category_id, category_label, description, photos, budget_min, budget_max,
    customer_budget, location_label, match_radius_meters, preferred_provider_id,
    request_mode, status, organization_id, project_id
  ) values (
    v.customer_id, v.category_id, v.category_label, v.description, coalesce(v.photos, '{}'),
    v.budget_min, v.budget_max, v.customer_budget, v.location_label, v.match_radius_meters,
    v.preferred_provider_id, v.request_mode, v.status, v.organization_id, v.project_id
  ) returning * into r;

  if v.preferred_time is not null then
    update public.service_requests set preferred_time = v.preferred_time, urgency = 'scheduled' where id = r.id;
  end if;

  perform public.set_request_location_from_label(r.id);
  v_opportunities := public.api_run_matching(r.id, 20);

  select * into r from public.service_requests where id = r.id;
  return jsonb_build_object('request', to_jsonb(r), 'opportunities', v_opportunities);
end;
$$;

create or replace function public.api_create_organization(p_owner uuid, p_org jsonb)
returns public.organizations
language plpgsql
security definer
set search_path = public
as $$
declare
  o public.organizations%rowtype;
begin
  insert into public.organizations (name, description, phone, email, area, owner_id, status)
  values (p_org->>'name', coalesce(p_org->>'description', ''), p_org->>'phone',
          p_org->>'email', p_org->>'area', p_owner, 'active')
  returning * into o;
  insert into public.organization_members (organization_id, profile_id, role)
  values (o.id, p_owner, 'owner');
  return o;
end;
$$;

create or replace function public.api_replace_weekly_availability(p_provider_id uuid, p_slots jsonb)
returns setof public.provider_availability
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('availability:' || p_provider_id::text, 0));
  delete from public.provider_availability where provider_id = p_provider_id;
  return query
    insert into public.provider_availability (provider_id, day_of_week, start_time, end_time, timezone)
    select p_provider_id, (s->>'dayOfWeek')::smallint, (s->>'startTime')::time, (s->>'endTime')::time,
           coalesce(s->>'timezone', 'Africa/Accra')
    from jsonb_array_elements(coalesce(p_slots, '[]'::jsonb)) s
    returning *;
end;
$$;

create or replace function public.api_capture_subscription(
  p_subscription_id uuid, p_transaction_id text, p_channel text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.provider_subscriptions%rowtype;
  v_start timestamptz;
begin
  select * into s from public.provider_subscriptions where id = p_subscription_id;
  if not found then return false; end if;
  -- One capture per provider at a time, so two payments stack.
  perform pg_advisory_xact_lock(hashtextextended('subscription:' || s.provider_id::text, 0));
  v_start := greatest(now(), coalesce(public.provider_subscription_expiry(s.provider_id), now()));
  update public.provider_subscriptions
  set status = 'paid', paid_at = now(), starts_at = v_start,
      expires_at = v_start + make_interval(secs => s.period_days * 86400),
      gateway_transaction_id = p_transaction_id, channel = p_channel
  where id = s.id and status = 'pending';
  return found;
end;
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'api_run_matching(uuid,integer)', 'api_create_request(jsonb)', 'api_create_organization(uuid,jsonb)',
    'api_replace_weekly_availability(uuid,jsonb)', 'api_capture_subscription(uuid,text,text)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end
$$;

-- 12. A direct request made without the API notifies its provider -----------

revoke insert on public.request_opportunities from anon, authenticated;
grant insert (request_id, provider_id, score, status) on public.request_opportunities to authenticated;

drop policy if exists "customers notify their chosen provider" on public.request_opportunities;
create policy "customers notify their chosen provider" on public.request_opportunities
  for insert to authenticated
  with check (
    status = 'NOTIFIED'
    and exists (
      select 1 from public.service_requests r
      where r.id = request_opportunities.request_id
        and r.customer_id = (select auth.uid())
        and r.preferred_provider_id = request_opportunities.provider_id
        and r.status = 'awaiting_provider'
    )
  );

-- 13. Area coverage and balance reminders without per-row queries -----------

create or replace function public.admin_area_coverage()
returns table (area text, supply bigint, demand bigint)
language sql
stable
security definer
set search_path = public
as $$
  with p as (
    select lower(coalesce(area, '')) as label, count(*) as n
    from public.profiles where role = 'provider' group by 1
  ), r as (
    select lower(coalesce(location_label, '')) as label, count(*) as n
    from public.service_requests group by 1
  )
  select c.name,
    coalesce((select sum(n) from p where starts_with(p.label, lower(c.name))), 0)::bigint,
    coalesce((select sum(n) from r where starts_with(r.label, lower(c.name))), 0)::bigint
  from public.area_centroids c;
$$;

create or replace function public.send_balance_reminders()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.notifications (user_id, type, title, body, data)
  select
    j.customer_id,
    'BALANCE_REMINDER',
    'Confirm your job',
    '"' || j.title || '" is finished. Confirm it once you are happy with the work.',
    jsonb_build_object('jobId', j.id)
  from public.jobs j
  cross join lateral (
    select count(*) as sent, max(n.created_at) as last_sent
    from public.notifications n
    where n.user_id = j.customer_id and n.type = 'BALANCE_REMINDER' and n.data ->> 'jobId' = j.id::text
  ) s
  where j.status = 'awaiting_completion_confirmation'
    and j.provider_completed_at < now() - interval '24 hours'
    and not exists (select 1 from public.disputes d where d.job_id = j.id)
    and (s.sent = 0 or (s.sent = 1 and j.provider_completed_at < now() - interval '48 hours'))
    and (s.last_sent is null or s.last_sent <= now() - interval '20 hours');
end;
$$;

commit;
