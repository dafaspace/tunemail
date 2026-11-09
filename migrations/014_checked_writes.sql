-- 014 - the shared tables accept only what can be checked
--
-- Review of 8 Nov 2026 (docs/review-2026-11-08.md), findings 98, 14, 62, 13, 18,
-- 37, 100, 99, 74, 86, 108, 16, 92.
--
-- track_links is the one table every user and every public page reads: the
-- exact links, the sleeve, the preview. Its policy said "writable by
-- authenticated", and sign-up is open, so any account could put any URL into
-- any row through the REST API with the public key - a phishing link behind
-- a Spotify button with no search mark, someone else's picture in the
-- messenger card, a dead preview, a month-long miss marker on a hit. Every
-- check the app makes on a link (URL_SHAPE, verifyDirectUrl, the review queue)
-- lived in the browser, where the attacker does not have to run it.
--
-- So writes go through one function that checks them, and direct writes stop:
--   - a link is kept only on a known platform and in that platform's track
--     shape; artwork only from the platforms' image hosts; previews only from
--     Apple (Deezer's are signed for 15 minutes, measured 8 Nov, so a stored
--     one is dead for everybody a quarter of an hour later);
--   - a row is one recording: links that arrive with a different ISRC than the
--     row's are refused, not merged;
--   - what is there is not overwritten. A platform already filled stays as it
--     is, and the answer says which ones were refused, so a person's
--     correction goes to the review queue (link_review) instead. Reviewers may
--     replace, and the old value is kept in direct_urls_prev;
--   - updated_by is the caller, always;
--   - the miss marker is set only on a row that has nothing to hide.
--
-- What this does NOT stop: a well-formed link to the wrong recording, written
-- into an EMPTY slot. Shape is checkable in SQL, identity is not. The worker
-- could check identity (it can ask the platform what the link points at); that
-- is the next step if the review queue ever shows it happening.
--
-- Also here, because they are the same class (a column the client can write
-- that only the system should):
--   - profiles.is_reviewer could be set by anyone on their own row (100);
--   - feedback.telegram_message_id could be set by the client, so a reply from
--     Telegram could be routed to the wrong person's row (99, 74); reply and
--     replied_at likewise;
--   - feedback had no rate limit for signed-in people (86), and the screenshot
--     folder no quota (108).
--
-- Run 014_checked_writes_test.sql FIRST. It applies all of this inside a
-- transaction, tries every attack and every ordinary path, and rolls back.
-- Apply this file only when the test reports every line OK.
--
-- Run in Supabase -> SQL Editor. Safe to run twice.

-- ── 1. Link shapes, the same ones the app checks (URL_SHAPE in index.html) ──
create or replace function public.track_links_url_ok(k text, v text) returns boolean
language sql immutable set search_path = public as $$
  select coalesce(case k
    when 'spotify'      then v ~ '^https://open\.spotify\.com/(intl-[a-z]{2}/)?track/[A-Za-z0-9]{22}(\?[^\s"<>]*)?$'
    when 'appleMusic'   then v ~ '^https://music\.apple\.com/[a-z]{2}/(album/[^/\s"<>?]+/[0-9]+\?i=[0-9]+|song/[^/\s"<>?]+/[0-9]+)$'
    when 'deezer'       then v ~ '^https://(www\.)?deezer\.com/([a-z]{2}/)?track/[0-9]+(\?[^\s"<>]*)?$'
    when 'tidal'        then v ~ '^https://(listen\.)?tidal\.com/(browse/)?track/[0-9]+(\?[^\s"<>]*)?$'
    when 'bandcamp'     then v ~ '^https://[a-z0-9-]+\.bandcamp\.com/track/[A-Za-z0-9_-]+/?$'
    when 'youtubeMusic' then v ~ '^https://music\.youtube\.com/watch\?v=[A-Za-z0-9_-]{11}(&[^\s"<>]*)?$'
    when 'soundcloud'   then v ~ '^https://(m\.)?soundcloud\.com/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/?$'
    else false end, false)
$$;

create or replace function public.track_links_art_ok(v text) returns boolean
language sql immutable as $$
  select coalesce(v ~ '^https://([a-z0-9-]+\.)*(mzstatic\.com|dzcdn\.net|scdn\.co|bcbits\.com)/[^\s"<>]*$', false)
$$;

create or replace function public.track_links_preview_ok(v text) returns boolean
language sql immutable as $$
  select coalesce(v ~ '^https://([a-z0-9-]+\.)*(itunes\.apple\.com|mzstatic\.com)/[^\s"<>]*$', false)
$$;

-- ── 2. The one way in ────────────────────────────────────────────────────────
create or replace function public.track_links_put(
  p_artist  text,
  p_track   text,
  p_isrc    text    default null,
  p_direct  jsonb   default null,
  p_artwork text    default null,
  p_preview text    default null,
  p_missed  boolean default false
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid      uuid := auth.uid();
  v_artist   text := lower(trim(coalesce(p_artist, '')));
  v_track    text := lower(trim(coalesce(p_track, '')));
  v_isrc     text := upper(nullif(trim(coalesce(p_isrc, '')), ''));
  v_reviewer boolean := false;
  v_row      public.track_links%rowtype;
  v_in       jsonb := '{}'::jsonb;
  v_old      jsonb;
  v_new      jsonb;
  v_refused  text[] := '{}';
  v_art      text := case when public.track_links_art_ok(p_artwork) then p_artwork end;
  v_prev     text := case when public.track_links_preview_ok(p_preview) then p_preview end;
  k text; v text;
begin
  if v_uid is null then return jsonb_build_object('ok', false, 'reason', 'not signed in'); end if;
  if v_artist = '' or v_track = '' or length(v_artist) > 300 or length(v_track) > 300 then
    return jsonb_build_object('ok', false, 'reason', 'bad key');
  end if;
  if v_isrc is not null and v_isrc !~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$' then v_isrc := null; end if;
  select coalesce(p.is_reviewer, false) into v_reviewer from public.profiles p where p.id = v_uid;
  v_reviewer := coalesce(v_reviewer, false);

  if p_direct is not null and jsonb_typeof(p_direct) = 'object' then
    for k, v in select e.key, e.value from jsonb_each_text(p_direct) e loop
      if public.track_links_url_ok(k, v) then v_in := v_in || jsonb_build_object(k, v); end if;
    end loop;
  end if;

  insert into public.track_links (artist, track_name) values (v_artist, v_track)
  on conflict (artist, track_name) do nothing;
  select * into v_row from public.track_links
   where artist = v_artist and track_name = v_track for update;

  -- One row, one recording.
  if v_isrc is not null and v_row.isrc is not null and v_row.isrc <> v_isrc and not v_reviewer then
    return jsonb_build_object('ok', false, 'reason', 'other recording');
  end if;

  v_old := coalesce(v_row.direct_urls, '{}'::jsonb);
  if jsonb_typeof(v_old) <> 'object' then v_old := '{}'::jsonb; end if;
  v_new := v_old;
  for k, v in select e.key, e.value from jsonb_each_text(v_in) e loop
    if not (v_new ? k) or v_reviewer then
      v_new := v_new || jsonb_build_object(k, v);
    elsif v_new ->> k <> v then
      v_refused := v_refused || k;
    end if;
  end loop;

  update public.track_links set
    isrc             = case when v_reviewer and v_isrc is not null then v_isrc
                            else coalesce(v_row.isrc, v_isrc) end,
    direct_urls      = case when v_new = '{}'::jsonb then v_row.direct_urls else v_new end,
    direct_urls_prev = case when v_new <> v_old and v_old <> '{}'::jsonb then v_old
                            else v_row.direct_urls_prev end,
    updated_by       = case when v_new <> v_old then v_uid else v_row.updated_by end,
    artwork_url      = coalesce(v_row.artwork_url, v_art),
    preview_url      = coalesce(v_row.preview_url, v_prev),
    enrich_missed_at = case
                         when v_art is not null or v_in <> '{}'::jsonb then null
                         when p_missed and v_row.artwork_url is null and v_old = '{}'::jsonb then now()
                         else v_row.enrich_missed_at end,
    updated_at       = now()
  where artist = v_artist and track_name = v_track;

  return jsonb_build_object('ok', true, 'refused', to_jsonb(v_refused));
end;
$$;

revoke all on function public.track_links_put(text, text, text, jsonb, text, text, boolean) from public, anon;
grant execute on function public.track_links_put(text, text, text, jsonb, text, text, boolean) to authenticated;

-- ── 3. Direct writes stop; reading stays open ───────────────────────────────
do $$
declare p record;
begin
  for p in select policyname from pg_policies
            where schemaname = 'public' and tablename = 'track_links'
              and cmd in ('INSERT', 'UPDATE', 'DELETE', 'ALL') loop
    execute format('drop policy %I on public.track_links', p.policyname);
  end loop;
end $$;
revoke insert, update, delete on public.track_links from anon, authenticated;
grant select on public.track_links to anon, authenticated;
drop policy if exists track_links_read on public.track_links;
create policy track_links_read on public.track_links for select to anon, authenticated using (true);

-- ── 4. What is already there gets the same checks ───────────────────────────
-- Deezer previews are all dead by now (signed for 15 minutes); a sleeve or a
-- preview from anywhere else was never ours to show.
update public.track_links set preview_url = null
 where preview_url is not null and not public.track_links_preview_ok(preview_url);
update public.track_links set artwork_url = null
 where artwork_url is not null and not public.track_links_art_ok(artwork_url);
-- A link on a known platform in the wrong shape goes (an album page, a search);
-- one that is not https at all goes. Old keys from Odesli on other platforms
-- stay if they are https: nothing can add new ones, and they were real links.
update public.track_links t set direct_urls = (
    select nullif(coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb), '{}'::jsonb)
      from jsonb_each(t.direct_urls) e
     where jsonb_typeof(e.value) = 'string'
       and (e.value #>> '{}') like 'https://%'
       and (e.key not in ('spotify','appleMusic','deezer','tidal','bandcamp','youtubeMusic','soundcloud')
            or public.track_links_url_ok(e.key, e.value #>> '{}')))
 where t.direct_urls is not null and jsonb_typeof(t.direct_urls) = 'object';

-- ── 5. is_reviewer is the owner's to give ───────────────────────────────────
create or replace function public.profiles_keep_reviewer() returns trigger
language plpgsql set search_path = public as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then new.is_reviewer := false;
    else new.is_reviewer := old.is_reviewer; end if;
  end if;
  return new;
end;
$$;
drop trigger if exists profiles_keep_reviewer_trg on public.profiles;
create trigger profiles_keep_reviewer_trg before insert or update on public.profiles
  for each row execute function public.profiles_keep_reviewer();

-- ── 6. feedback: the system's columns, and a daily ceiling ──────────────────
create or replace function public.feedback_keep_system_columns() returns trigger
language plpgsql set search_path = public as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.telegram_message_id := null;
      new.reply := null;
      new.replied_at := null;
      -- Thirty a day is far above honest use; guests are limited by the worker.
      if (select count(*) from public.feedback f
           where f.user_id = new.user_id and f.created_at > now() - interval '1 day') >= 30 then
        raise exception 'Too many messages today. Try again tomorrow.';
      end if;
    else
      new.telegram_message_id := old.telegram_message_id;
      new.reply := old.reply;
      new.replied_at := old.replied_at;
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists feedback_keep_system_columns_trg on public.feedback;
create trigger feedback_keep_system_columns_trg before insert or update on public.feedback
  for each row execute function public.feedback_keep_system_columns();

-- A message id names one report. Any id already on two rows is ambiguous, so
-- neither row can be matched by a reply; clearing them is the honest state.
update public.feedback f set telegram_message_id = null
 where f.telegram_message_id in (
   select telegram_message_id from public.feedback
    where telegram_message_id is not null
    group by telegram_message_id having count(*) > 1);
drop index if exists public.feedback_telegram_message_id_idx;
create unique index if not exists feedback_telegram_message_id_uniq
  on public.feedback (telegram_message_id) where telegram_message_id is not null;

-- ── 7. Screenshots: fifty per person ────────────────────────────────────────
drop policy if exists "feedback shots: own folder insert" on storage.objects;
create policy "feedback shots: own folder insert"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'feedback-screenshots'
    and (storage.foldername(name))[1] = auth.uid()::text
    and (select count(*) from storage.objects o
          where o.bucket_id = 'feedback-screenshots'
            and (storage.foldername(o.name))[1] = auth.uid()::text) < 50
  );

-- ── 8. Confirm. Expect: one select policy on track_links, no write policy,
--      and the function present.
select (select count(*) from pg_policies where tablename = 'track_links' and cmd = 'SELECT') as read_policies,
       (select count(*) from pg_policies where tablename = 'track_links' and cmd <> 'SELECT') as write_policies,
       (select count(*) from pg_proc where proname = 'track_links_put') as put_function;
