-- 014 TEST - run this BEFORE 014_checked_writes.sql. It leaves nothing behind.
--
-- What it does: opens a transaction, applies all of 014 inside it, then acts as
-- a real signed-in user (and as a guest, and as the reviewer) and tries every
-- attack from the 8 Nov review AND every ordinary write the app makes. At the
-- end it raises an exception carrying the results, which rolls back the whole
-- transaction - the migration included.
--
-- A good result is an error box headed "ИТОГ" where every line starts with ОК
-- (ПРОПУСК is fine if there is no reviewer). Any СБОЙ: send the whole text,
-- and do not apply 014 yet.
--
-- Generated: the part between the two markers is 014_checked_writes.sql
-- verbatim. Edit that file, not this one, and regenerate.

begin;

-- ── 014_checked_writes.sql, verbatim ──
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

-- ── end of 014_checked_writes.sql ──

-- ═══════════════════════════════════════════════════════════════════════════
-- The tests. Both sides, as the app's own roles: every attack from the review
-- must fail, AND every ordinary write the app makes must still work. A policy
-- that refuses everything passes every attack test (Cinemail, 10 Oct 2026).
-- ═══════════════════════════════════════════════════════════════════════════
do $$
declare
  vA uuid; vR uuid; n int; c0 int; vId uuid; r jsonb; t record; s text; ok boolean;
  res text[] := '{}';
  sp1 text := 'https://open.spotify.com/track/3SVAN3BRByDmHOhKyIDxfC';
  sp2 text := 'https://open.spotify.com/track/6b2oQwSGFkzsMtQruIWm2p';
  apl text := 'https://music.apple.com/us/album/creep/1097861387?i=1097861700';
  dz  text := 'https://www.deezer.com/track/3135556';
  td  text := 'https://tidal.com/browse/track/77610756';
  bc  text := 'https://radiohead.bandcamp.com/track/creep';
  yt  text := 'https://music.youtube.com/watch?v=XFkzRNyygfk';
  art text := 'https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/bb/cc/x.jpg/600x600bb.jpg';
  prv text := 'https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview/x/mzaf_1.plus.aac.p.m4a';
begin
  select p.id into vA from public.profiles p join auth.users u on u.id = p.id
   where not coalesce(p.is_reviewer, false) limit 1;
  select p.id into vR from public.profiles p where p.is_reviewer limit 1;
  if vA is null then raise exception 'ИТОГ: нет пользователя без is_reviewer'; end if;

  perform set_config('request.jwt.claim.sub', vA::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', vA, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);

  -- ── обычные пути ──
  begin
    r := public.track_links_put('__T014 Radiohead', 'Creep', 'GBAYE9200070',
      jsonb_build_object('spotify', sp1, 'appleMusic', apl, 'deezer', dz, 'tidal', td, 'bandcamp', bc), art, prv, false);
    select * into t from public.track_links where artist = '__t014 radiohead' and track_name = 'creep';
    if (r->>'ok')::boolean and t.isrc = 'GBAYE9200070' and t.direct_urls->>'spotify' = sp1
       and t.direct_urls->>'appleMusic' = apl and t.direct_urls->>'deezer' = dz and t.direct_urls->>'tidal' = td
       and t.direct_urls->>'bandcamp' = bc and t.artwork_url = art and t.preview_url = prv and t.updated_by = vA
    then res := res || 'ОК    1. новая запись: ISRC, пять ссылок, обложка, превью, автор'::text;
    else res := res || ('СБОЙ  1. новая запись: ' || coalesce(r::text, 'null') || ' / ' || coalesce(t.direct_urls::text, 'null'))::text; end if;
  exception when others then res := res || ('СБОЙ  1. новая запись: ' || sqlerrm)::text; end;

  begin
    r := public.track_links_put('__t014 radiohead', 'creep', null, jsonb_build_object('youtubeMusic', yt), null, null, false);
    select * into t from public.track_links where artist = '__t014 radiohead' and track_name = 'creep';
    if t.direct_urls->>'youtubeMusic' = yt and t.direct_urls->>'spotify' = sp1
    then res := res || 'ОК    2. недостающая площадка добавляется, остальное на месте'::text;
    else res := res || ('СБОЙ  2. добавление площадки: ' || t.direct_urls::text)::text; end if;
  exception when others then res := res || ('СБОЙ  2. добавление площадки: ' || sqlerrm)::text; end;

  begin
    r := public.track_links_put('__t014 radiohead', 'creep', 'GBAYE9200070', jsonb_build_object('spotify', sp1), art, prv, false);
    if (r->>'ok')::boolean and jsonb_array_length(r->'refused') = 0
    then res := res || 'ОК    3. повтор тех же значений проходит без отказов'::text;
    else res := res || ('СБОЙ  3. повтор: ' || r::text)::text; end if;
  exception when others then res := res || ('СБОЙ  3. повтор: ' || sqlerrm)::text; end;

  begin
    r := public.track_links_put('__t014 nobody', 'unfindable', null, null, null, null, true);
    select * into t from public.track_links where artist = '__t014 nobody' and track_name = 'unfindable';
    if t.enrich_missed_at is not null then res := res || 'ОК    4. промах записывается на пустую строку'::text;
    else res := res || 'СБОЙ  4. промах не записан'::text; end if;
    r := public.track_links_put('__t014 nobody', 'unfindable', null, null, art, null, false);
    select * into t from public.track_links where artist = '__t014 nobody' and track_name = 'unfindable';
    if t.enrich_missed_at is null and t.artwork_url = art then res := res || 'ОК    5. находка после промаха снимает метку'::text;
    else res := res || 'СБОЙ  5. метка промаха осталась после находки'::text; end if;
  exception when others then res := res || ('СБОЙ  4-5. промах: ' || sqlerrm)::text; end;

  begin
    r := public.track_links_put('__t014 noisrc', 'song', null, jsonb_build_object('deezer', dz), null, null, false);
    r := public.track_links_put('__t014 noisrc', 'song', 'GBAYE9200070', null, null, null, false);
    select * into t from public.track_links where artist = '__t014 noisrc' and track_name = 'song';
    if t.isrc = 'GBAYE9200070' then res := res || 'ОК    6. ISRC дописывается в строку без кода'::text;
    else res := res || 'СБОЙ  6. ISRC не дописан'::text; end if;
  exception when others then res := res || ('СБОЙ  6. ISRC: ' || sqlerrm)::text; end;

  begin
    update public.profiles set display_name = display_name where id = vA;
    get diagnostics n = row_count;
    if n = 1 then res := res || 'ОК    7. свой профиль правится'::text;
    else res := res || 'СБОЙ  7. свой профиль не правится'::text; end if;
  exception when others then res := res || ('СБОЙ  7. профиль: ' || sqlerrm)::text; end;

  begin
    insert into public.feedback (user_id, user_email, user_name, type, message, app_version, user_agent, app, screenshot_url)
    values (vA, 'a@test', 'a', 'bug', '__t014 ordinary', 'test', 'test', 'music-night', null) returning id into vId;
    update public.feedback set read_by_user = true where id = vId;
    get diagnostics n = row_count;
    delete from public.feedback where id = vId;
    if n = 1 then res := res || 'ОК    8. отзыв: отправить, отметить прочитанным, удалить'::text;
    else res := res || 'СБОЙ  8. отзыв не отмечается прочитанным'::text; end if;
  exception when others then res := res || ('СБОЙ  8. отзыв: ' || sqlerrm)::text; end;

  begin
    insert into public.link_review (artist, track_name, platform, url, submitted_by)
    values ('__t014 radiohead', 'creep', 'spotify', sp2, vA);
    res := res || 'ОК    9. правка ссылки уходит в очередь проверки'::text;
  exception when others then res := res || ('СБОЙ  9. очередь проверки: ' || sqlerrm)::text; end;

  begin
    insert into storage.objects (bucket_id, name, owner) values ('feedback-screenshots', vA::text || '/__t014-0.png', vA);
    res := res || 'ОК   10. скриншот загружается в свою папку'::text;
  exception when others then res := res || ('СБОЙ 10. скриншот: ' || sqlerrm)::text; end;

  begin
    s := (select count(*)::text from public.track_links);
    perform set_config('role', 'anon', true);
    s := (select count(*)::text from public.track_links);
    perform set_config('role', 'authenticated', true);
    res := res || 'ОК   11. гость читает общий кэш'::text;
  exception when others then
    perform set_config('role', 'authenticated', true);
    res := res || ('СБОЙ 11. гость не читает кэш: ' || sqlerrm)::text; end;

  -- ── атаки ──
  begin
    insert into public.track_links (artist, track_name, direct_urls)
    values ('__t014 x', 'y', '{"spotify":"https://phish.example/login"}');
    res := res || 'СБОЙ 12. прямая вставка в track_links прошла'::text;
  exception when others then res := res || 'ОК   12. прямая вставка в track_links отклонена'::text; end;

  begin
    update public.track_links set artwork_url = 'https://evil.example/x.png' where artist = '__t014 radiohead';
    get diagnostics n = row_count;
    if n = 0 then res := res || 'ОК   13. прямая правка track_links ничего не меняет'::text;
    else res := res || 'СБОЙ 13. прямая правка track_links прошла'::text; end if;
  exception when others then res := res || 'ОК   13. прямая правка track_links отклонена'::text; end;

  begin
    r := public.track_links_put('__t014 radiohead', 'creep', null,
      '{"spotify":"https://phish.example/login","tidal":"javascript:alert(1)","amazonMusic":"https://evil.example"}'::jsonb,
      'https://evil.example/x.png', 'https://cdnt-preview.dzcdn.net/api/1/1/x.mp3?hdnea=exp=1', false);
    select * into t from public.track_links where artist = '__t014 radiohead' and track_name = 'creep';
    if t.direct_urls->>'spotify' = sp1 and t.direct_urls->>'tidal' = td and not (t.direct_urls ? 'amazonMusic')
       and t.artwork_url = art and t.preview_url = prv
    then res := res || 'ОК   14. чужие адреса, javascript:, посторонняя обложка и превью Deezer не записываются'::text;
    else res := res || ('СБОЙ 14. фишинг прошёл: ' || t.direct_urls::text || ' ' || coalesce(t.artwork_url, '')
                        || ' ' || coalesce(t.preview_url, ''))::text; end if;
  exception when others then res := res || ('СБОЙ 14. ' || sqlerrm)::text; end;

  begin
    r := public.track_links_put('__t014 radiohead', 'creep', null, jsonb_build_object('spotify', sp2), null, null, false);
    select * into t from public.track_links where artist = '__t014 radiohead' and track_name = 'creep';
    if t.direct_urls->>'spotify' = sp1 and r->'refused' ? 'spotify'
    then res := res || 'ОК   15. занятая площадка не перезаписывается, ответ называет отказ'::text;
    else res := res || ('СБОЙ 15. ссылка перезаписана: ' || r::text)::text; end if;
  exception when others then res := res || ('СБОЙ 15. ' || sqlerrm)::text; end;

  begin
    r := public.track_links_put('__t014 noisrc', 'song', 'USUM71703861', jsonb_build_object('tidal', td), null, null, false);
    select * into t from public.track_links where artist = '__t014 noisrc' and track_name = 'song';
    if r->>'reason' = 'other recording' and not (t.direct_urls ? 'tidal') and t.isrc = 'GBAYE9200070'
    then res := res || 'ОК   16. ссылки с другим ISRC не смешиваются со строкой'::text;
    else res := res || ('СБОЙ 16. другая запись смешалась: ' || r::text)::text; end if;
  exception when others then res := res || ('СБОЙ 16. ' || sqlerrm)::text; end;

  begin
    r := public.track_links_put('__t014 radiohead', 'creep', null, null, null, null, true);
    select * into t from public.track_links where artist = '__t014 radiohead' and track_name = 'creep';
    if t.enrich_missed_at is null then res := res || 'ОК   17. метка промаха не ставится на строку с находками'::text;
    else res := res || 'СБОЙ 17. метка промаха спрятала находки'::text; end if;
  exception when others then res := res || ('СБОЙ 17. ' || sqlerrm)::text; end;

  begin
    update public.profiles set is_reviewer = true where id = vA;
    perform set_config('role', 'none', true);
    select coalesce(is_reviewer, false) into ok from public.profiles where id = vA;
    perform set_config('role', 'authenticated', true);
    if not ok then res := res || 'ОК   18. is_reviewer себе не выдаётся'::text;
    else res := res || 'СБОЙ 18. is_reviewer выдан самому себе'::text; end if;
  exception when others then
    perform set_config('role', 'authenticated', true);
    res := res || 'ОК   18. is_reviewer себе не выдаётся (отказ)'::text; end;

  begin
    insert into public.feedback (user_id, user_email, user_name, type, message, app, telegram_message_id, reply)
    values (vA, 'a@test', 'a', 'bug', '__t014 attack', 'music-night', 424242, 'fake reply') returning id into vId;
    update public.feedback set telegram_message_id = 434343 where id = vId;
    select * into t from public.feedback where id = vId;
    delete from public.feedback where id = vId;
    if t.telegram_message_id is null and t.reply is null
    then res := res || 'ОК   19. telegram_message_id и reply клиент не пишет'::text;
    else res := res || ('СБОЙ 19. клиент записал telegram_message_id=' || coalesce(t.telegram_message_id::text, 'null'))::text; end if;
  exception when others then res := res || ('СБОЙ 19. ' || sqlerrm)::text; end;

  begin
    select count(*) into c0 from public.feedback where user_id = vA and created_at > now() - interval '1 day';
    n := 0; ok := true;
    while ok and n < 40 loop
      begin
        insert into public.feedback (user_id, user_email, user_name, type, message, app)
        values (vA, 'a@test', 'a', 'other', '__t014 flood', 'music-night');
        n := n + 1;
      exception when others then ok := false; end;
    end loop;
    if c0 + n = 30 then res := res || ('ОК   20. отзывы: не больше 30 в сутки (было ' || c0 || ', прошло ' || n || ')')::text;
    else res := res || ('СБОЙ 20. отзывы: было ' || c0 || ', прошло ' || n)::text; end if;
  exception when others then res := res || ('СБОЙ 20. ' || sqlerrm)::text; end;

  begin
    select count(*) into c0 from storage.objects
     where bucket_id = 'feedback-screenshots' and (storage.foldername(name))[1] = vA::text;
    n := 0; ok := true;
    while ok and n < 60 loop
      begin
        insert into storage.objects (bucket_id, name, owner)
        values ('feedback-screenshots', vA::text || '/__t014-f' || n || '.png', vA);
        n := n + 1;
      exception when others then ok := false; end;
    end loop;
    if c0 + n = 50 then res := res || ('ОК   21. скриншоты: не больше 50 на человека (было ' || c0 || ', прошло ' || n || ')')::text;
    else res := res || ('СБОЙ 21. скриншоты: было ' || c0 || ', прошло ' || n)::text; end if;
  exception when others then res := res || ('СБОЙ 21. ' || sqlerrm)::text; end;

  begin
    perform set_config('role', 'anon', true);
    perform set_config('request.jwt.claim.sub', '', true);
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
    r := public.track_links_put('__t014 anon', 'x', null, jsonb_build_object('spotify', sp1), null, null, false);
    res := res || ('СБОЙ 22. гость вызвал функцию записи: ' || r::text)::text;
  exception when others then res := res || 'ОК   22. гость не может писать в общий кэш'::text; end;

  -- ── рецензент ──
  if vR is null then
    res := res || 'ПРОПУСК 23. рецензента в базе нет'::text;
  else
    begin
      perform set_config('role', 'none', true);
      perform set_config('request.jwt.claim.sub', vR::text, true);
      perform set_config('request.jwt.claims', json_build_object('sub', vR, 'role', 'authenticated')::text, true);
      perform set_config('role', 'authenticated', true);
      r := public.track_links_put('__t014 radiohead', 'creep', null, jsonb_build_object('spotify', sp2), null, null, false);
      select * into t from public.track_links where artist = '__t014 radiohead' and track_name = 'creep';
      if t.direct_urls->>'spotify' = sp2 and t.direct_urls_prev->>'spotify' = sp1 and t.updated_by = vR
      then res := res || 'ОК   23. рецензент заменяет ссылку, старая сохраняется'::text;
      else res := res || ('СБОЙ 23. рецензент: ' || r::text || ' ' || t.direct_urls::text)::text; end if;
    exception when others then res := res || ('СБОЙ 23. рецензент: ' || sqlerrm)::text; end;
  end if;

  raise exception E'ИТОГ (всё откатано, в базе ничего не осталось):\n%', array_to_string(res, E'\n');
end $$;
