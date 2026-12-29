-- Security fixes. Safe to run more than once, and safe whether or not 0089
-- has been applied yet (this never changes which buckets are public).

-- 1. Private media: read a file only if it was actually shared with you --------

create index if not exists chat_messages_sender_idx on public.chat_messages (sender_id);

drop policy if exists "chat participants read chat media" on storage.objects;
create policy "chat participants read chat media" on storage.objects
  for select to authenticated
  using (
    bucket_id in ('chat-photos', 'chat-audio')
    and (
      (storage.foldername(name))[1] = auth.uid()::text
      or public.is_admin()
      -- A file is shared with you only if its uploader sent it in a message
      -- in a chat you are part of.
      or exists (
        select 1 from public.chat_messages m
        join public.chat_threads t on t.id = m.thread_id
        where auth.uid() in (t.customer_id, t.provider_id)
          and m.sender_id::text = (storage.foldername(objects.name))[1]
          and (
            right(split_part(m.image_url, '?', 1), length(objects.name) + 1) = '/' || objects.name
            or right(split_part(m.audio_url, '?', 1), length(objects.name) + 1) = '/' || objects.name
          )
      )
    )
  );

drop policy if exists "people involved read request photos" on storage.objects;
create policy "people involved read request photos" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'request-photos'
    and (
      (storage.foldername(name))[1] = auth.uid()::text
      or public.is_admin()
      or exists (
        select 1 from public.service_requests r
        cross join lateral unnest(r.photos) as photo
        where r.customer_id::text = (storage.foldername(objects.name))[1]
          and right(split_part(photo, '?', 1), length(objects.name) + 1) = '/' || objects.name
          and public.can_view_request(r.id)
      )
      or exists (
        select 1 from public.job_posts jp
        cross join lateral unnest(jp.photos) as photo
        where jp.customer_id::text = (storage.foldername(objects.name))[1]
          and right(split_part(photo, '?', 1), length(objects.name) + 1) = '/' || objects.name
          and ((jp.status = 'open' and jp.expires_at > now()) or public.has_job_post_interest(jp.id))
      )
    )
  );

-- 2. Opening a chat ------------------------------------------------------------

create or replace function public.opened_chat_threads_today()
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select count(*)::int from public.chat_threads
  where customer_id = auth.uid() and created_at > now() - interval '1 day';
$$;
revoke all on function public.opened_chat_threads_today() from public, anon;
grant execute on function public.opened_chat_threads_today() to authenticated;

drop policy if exists "customers open a thread on their own request" on public.chat_threads;
create policy "customers open a thread on their own request" on public.chat_threads
  for insert to authenticated
  with check (
    auth.uid() = customer_id
    and provider_id <> customer_id
    and job_post_id is null
    and exists (
      select 1 from public.profiles p
      where p.id = chat_threads.provider_id
        and (p.role = 'provider' or p.provider_category is not null)
    )
    and not public.is_blocked_between(customer_id, provider_id)
    and (request_id is null or exists (
      select 1 from public.service_requests r
      where r.id = chat_threads.request_id and r.customer_id = auth.uid()
    ))
    and (job_id is null or exists (
      select 1 from public.jobs j
      where j.id = chat_threads.job_id
        and j.customer_id = chat_threads.customer_id
        and j.provider_id = chat_threads.provider_id
    ))
    and public.opened_chat_threads_today() < 30
  );

-- 3. A quote's badge comes from the provider's record, not from the app --------

create or replace function public.set_quote_badge()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  p public.profiles%rowtype;
begin
  if auth.role() = 'authenticated' and new.status = 'sent' then
    select * into p from public.profiles where id = new.provider_id;
    new.badge_kind := case
      when p.provider_certified then 'certified'
      when p.provider_verified then 'verified'
      else 'unverified' end;
    new.badge_label := case
      when p.provider_certified then 'Certified'
      when p.provider_verified then 'Identity verified'
      else 'Not yet verified' end;
  end if;
  return new;
end;
$$;

drop trigger if exists quotes_set_badge on public.quotes;
create trigger quotes_set_badge
  before insert on public.quotes
  for each row execute function public.set_quote_badge();

-- 4. Verification submissions: only documents, only your own -------------------

revoke insert, update, delete on public.provider_verifications from anon, authenticated;
grant insert (provider_id, doc_urls) on public.provider_verifications to authenticated;

drop policy if exists "providers submit own verification" on public.provider_verifications;
create policy "providers submit own verification" on public.provider_verifications
  for insert to authenticated
  with check (
    auth.uid() = provider_id
    and not exists (
      select 1 from unnest(doc_urls) as doc
      where split_part(doc, '/', 1) <> auth.uid()::text
    )
  );

-- 5. Disputes: only against the provider on your own job -----------------------

drop policy if exists "customers open disputes on their jobs" on public.disputes;
create policy "customers open disputes on their jobs" on public.disputes
  for insert to authenticated
  with check (
    auth.uid() = customer_id
    and exists (
      select 1 from public.jobs j
      where j.id = disputes.job_id
        and j.customer_id = auth.uid()
        and j.provider_id = disputes.provider_id
        and (j.completed_at is null or j.completed_at > now() - interval '48 hours')
    )
  );
revoke insert on public.disputes from anon, authenticated;
grant insert (job_id, customer_id, provider_id, reason, description)
  on public.disputes to authenticated;

-- 6. Providers may change only the status of their own opportunity -------------

revoke update on public.request_opportunities from anon, authenticated;
grant update (status) on public.request_opportunities to authenticated;

-- 7. Providers cannot mark their own skills verified ---------------------------

revoke insert, update on public.provider_skills from anon, authenticated;
grant insert (provider_id, skill_id, years_experience, updated_at)
  on public.provider_skills to authenticated;
grant update (provider_id, skill_id, years_experience, updated_at)
  on public.provider_skills to authenticated;

-- 8. A suspended account cannot keep writing -----------------------------------

create or replace function public.not_suspended()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select not exists (
    select 1 from public.profiles where id = auth.uid() and suspended_at is not null
  );
$$;
revoke all on function public.not_suspended() from public, anon;
grant execute on function public.not_suspended() to authenticated;

do $$
declare t text;
begin
  foreach t in array array[
    'chat_threads', 'chat_messages', 'job_posts', 'job_post_interests',
    'reviews', 'customer_reviews', 'service_requests', 'quotes'
  ] loop
    execute format('drop policy if exists "suspended accounts cannot add" on public.%I', t);
    execute format(
      'create policy "suspended accounts cannot add" on public.%I as restrictive for insert to authenticated with check (public.not_suspended())', t);
  end loop;
  foreach t in array array['job_posts', 'job_post_interests'] loop
    execute format('drop policy if exists "suspended accounts cannot change" on public.%I', t);
    execute format(
      'create policy "suspended accounts cannot change" on public.%I as restrictive for update to authenticated using (public.not_suspended())', t);
  end loop;
end
$$;
